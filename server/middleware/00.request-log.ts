// 文件名带 00. 前缀：Nitro 按文件名顺序执行中间件，保证它最先运行
import { createHash } from 'node:crypto'
import type { H3Event } from 'h3'
import {
  traceStore, parseTraceparent, newTraceId, newSpanId, log, redactUrl,
  type TraceCtx,
} from '../utils/trace'
import {
  loadClientIpConfig, resolveClientIp, describeClientIpConfig, isPrivateIp,
} from '../utils/client-ip'
import { recordTraffic, recordRequestLog } from '../utils/stats'

// ================= 配置 =================
// 配置有误会直接抛错：生产环境下中间件在启动时加载，起不来比悄悄失效好
const IP_CFG = loadClientIpConfig()
log.info('client-ip.config', describeClientIpConfig(IP_CFG))
for (const w of IP_CFG.warnings) log.warn('client-ip.config.warning', { warning: w })

// 不记录的路径（按 pathname 匹配，不含 query）
const SKIP = [/^\/_nuxt\//, /^\/__nuxt/, /^\/_ipx\//, /^\/favicon\.ico$/, /^\/health$/]

// 只记录白名单里的头，不含 cookie / authorization / 源站校验密钥头
const CAPTURE = [
  // 代理链（注意：这些是请求方「声明」的值，只有 client.* 才是判定结果）
  'x-forwarded-for', 'x-real-ip', 'forwarded', 'via',
  'x-forwarded-proto', 'x-forwarded-host', 'x-forwarded-port',
  // CDN 的客户端 IP / 地理信息
  'cf-connecting-ip', 'cf-connecting-ipv6', 'cf-ipcountry', 'cf-ray', 'cf-visitor',
  'true-client-ip',
  'x-amz-cf-id', 'cloudfront-viewer-country', 'cloudfront-viewer-address', 'cloudfront-is-mobile-viewer',
  'fastly-client-ip',
  'x-azure-clientip', 'x-azure-ref',
  'x-vercel-forwarded-for', 'x-vercel-ip-country',
  'ali-cdn-real-ip', 'x-client-ip', 'x-cluster-client-ip',
  // 请求与设备
  'host', 'user-agent', 'accept-language', 'accept', 'referer', 'origin',
  'content-type', 'content-length',
  'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform',
  'sec-ch-ua-platform-version', 'sec-ch-ua-model',
  'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest',
  'x-device-id', 'x-request-id', 'traceparent',
]

const MAX_HEADER_LEN = 512
const ID_RE = /^[\w.\-]{1,64}$/

// ================= 工具函数 =================
const chunkLen = (c: any) =>
  c == null ? 0 : typeof c === 'string' ? Buffer.byteLength(c) : (c.byteLength ?? c.length ?? 0)

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)

// Referer 常带 ?token= / ?code= 之类的敏感 query，只保留到 path
const stripQuery = (v: string) => v.replace(/[?#][\s\S]*$/, '')

// 同一类告警每分钟最多一条，避免被人刷日志
const lastWarn = new Map<string, number>()
function warnThrottled(key: string, data: Record<string, unknown>, everyMs = 60_000) {
  const now = Date.now()
  if (now - (lastWarn.get(key) ?? 0) < everyMs) return
  lastWarn.set(key, now)
  log.warn(key, data)
}

// ================= 中间件 =================
export default defineEventHandler((event) => {
  // 日志中间件的任何异常都不能影响业务请求
  try {
    handle(event)
  } catch (err) {
    try { log.warn('request.log.failed', { error: String((err as Error)?.stack ?? err) }) } catch { /* ignore */ }
  }
})

function handle(event: H3Event) {
  const req = event.node.req
  const res = event.node.res
  const h = req.headers
  const pathname = event.path.split('?', 1)[0] ?? '/'

  if (SKIP.some(r => r.test(pathname))) {
    // 不记日志，但要换掉 ALS 里的上下文：
    // enterWith 不会随请求结束自动退出，keep-alive 连接上可能读到上一个请求的 trace
    traceStore.enterWith({ traceId: newTraceId(), spanId: newSpanId(), parentSpanId: null })
    return
  }

  const start = process.hrtime.bigint()

  // ---- 来源：先解析 IP，再建 trace ----
  const client = resolveClientIp(IP_CFG, h, req.socket.remoteAddress)
  event.context.client = client
  event.context.clientIp = client.ip

  // 对端不可信却带着转发头，且对端是内网地址 / 自称来自 CF：多半是 TRUSTED_PROXIES 漏配或网段过期
  if (client.flags.includes('untrusted-peer-forwarded')
    && (isPrivateIp(client.socket) || h['cf-ray'] !== undefined || h['cf-connecting-ip'] !== undefined)) {
    warnThrottled('client-ip.untrusted-peer', {
      socket: client.socket,
      hint: '疑似 TRUSTED_PROXIES 漏配/代理网段已更新，或有人在伪造转发头；client.ip 已回退为对端地址',
    })
  }

  // ---- trace：沿用合法的 traceparent，否则新建；spanId 每个请求都新生成 ----
  const incoming = parseTraceparent(h['traceparent'])
  const ctx: TraceCtx = {
    traceId: incoming?.traceId ?? newTraceId(),
    spanId: newSpanId(),
    parentSpanId: incoming?.parentSpanId ?? null,
  }
  if (client.ip) ctx.clientIp = client.ip
  setResponseHeader(event, 'x-request-id', ctx.traceId)
  setResponseHeader(event, 'traceresponse', `00-${ctx.traceId}-${ctx.spanId}-01`)
  event.context.trace = ctx

  // 客户端自带的 x-request-id：校验后仅作附加字段，不作主键
  const rawReqId = first(h['x-request-id'])
  const clientReqId = rawReqId && ID_RE.test(rawReqId) ? rawReqId : null

  // 后续所有异步代码都能通过 currentTrace() 读到
  traceStore.enterWith(ctx)

  // ---- 设备标识 ----
  const rawDid = first(h['x-device-id']) || getCookie(event, 'did') || ''
  const deviceId = ID_RE.test(rawDid) ? rawDid : null
  // 弱指纹：只用于粗略归类，不能当设备身份
  const fp = createHash('sha256')
    .update([h['user-agent'], h['accept-language'], h['sec-ch-ua-platform']].join('|'))
    .digest('hex').slice(0, 16)

  // ---- 头白名单，单个值截断 ----
  const headers: Record<string, any> = {}
  for (const k of CAPTURE) {
    const v = h[k]
    if (v === undefined) continue
    const clean = (x: string) => (k === 'referer' ? stripQuery(x) : x).slice(0, MAX_HEADER_LEN)
    headers[k] = Array.isArray(v) ? v.map(clean) : clean(String(v))
  }

  // ---- 统计响应字节数（应用写出的字节，不含头与压缩/TLS 开销）----
  let bytesOut = 0
  const origWrite = res.write.bind(res) as any
  const origEnd = res.end.bind(res) as any
  ;(res as any).write = (chunk: any, ...a: any[]) => { bytesOut += chunkLen(chunk); return origWrite(chunk, ...a) }
  ;(res as any).end = (chunk?: any, ...a: any[]) => {
    if (typeof chunk !== 'function') bytesOut += chunkLen(chunk)
    return origEnd(chunk, ...a)
  }

  const safePath = redactUrl(event.path)
  // 事件回调里 store 可能丢失，显式带上 trace 字段
  const base = () => ({ traceId: ctx.traceId, spanId: ctx.spanId, user: ctx.userId ?? null })

  // ---- 请求开始：进程崩溃或请求卡死时至少有这一条 ----
  log.info('request.start', {
    ...base(),
    method: req.method,
    path: safePath,
    httpVersion: req.httpVersion,
    client: {
      ip: client.ip,                 // 最终判定
      via: client.via,               // 来源：socket / x-forwarded-for / CDN 头名
      trusted: client.trusted,       // 直连对端是否可信代理
      socket: client.socket,         // 直连对端
      port: req.socket.remotePort,
      chain: client.chain,           // 已验证路径：客户端 → 代理… → 对端
      ...(client.flags.length ? { flags: client.flags } : {}),
      ...(client.originVerified !== undefined ? { originVerified: client.originVerified } : {}),
    },
    device: { id: deviceId, fp },
    clientReqId,
    parentSpanId: ctx.parentSpanId,
    headers,
  })

  // ---- 请求结束 ----
  res.once('close', () => {
    try {
      ctx.userId = (event.context as any).user?.id ?? ctx.userId
      log.info('request.end', {
        ...base(),
        method: req.method,
        path: safePath,
        status: res.statusCode,
        headersSent: res.headersSent,        // false 时 status 只是默认值，响应没真正发出
        aborted: !res.writableFinished,      // 客户端中途断开
        durationMs: Math.round(Number(process.hrtime.bigint() - start) / 1e4) / 100,
        bytesIn: Number(h['content-length']) || 0, // 声明值；chunked 上传为 0
        bytesOut,
        client: { ip: client.ip },
      })
      // 概览页运行分析的流量计数（页面访问 = 非 API 的文档请求，其余为 API 请求）
      void recordTraffic({
        path: pathname,
        kind: pathname.startsWith('/api/') ? 'api' : 'page',
        status: res.statusCode,
        bytesOut,
      })
      // 路径分析页明细：逐条记录路径与用户/IP（fire-and-forget，失败不影响请求）
      const sessionUser = (event.context as any).user
      void recordRequestLog({
        method: req.method || 'GET',
        path: pathname,
        status: res.statusCode,
        durationMs: Math.round(Number(process.hrtime.bigint() - start) / 1e4) / 100,
        bytesOut,
        ip: client.ip,
        userId: typeof sessionUser?.dbId === 'number' ? sessionUser.dbId : null,
        userName: sessionUser?.name || sessionUser?.username || null,
        userEmail: sessionUser?.email || null,
      })
    } catch { /* 日志失败不影响连接收尾 */ }
  })
}