import { createHash } from 'node:crypto'
import {
  traceStore, parseTraceparent, newTraceId, newSpanId, log, redactUrl,
  type TraceCtx,
} from '../utils/trace'

// ================= 配置 =================
const TRUSTED = (process.env.TRUSTED_PROXIES || '')
  .split(',').map(s => s.trim()).filter(Boolean)
const CLIENT_IP_HEADER = (process.env.CLIENT_IP_HEADER || '').toLowerCase()

// 不记录的路径
const SKIP = [/^\/_nuxt\//, /^\/__nuxt/, /^\/_ipx\//, /^\/favicon\.ico$/, /^\/health$/]

// 只记录白名单里的头，不含 cookie / authorization
const CAPTURE = [
  // 代理链
  'x-forwarded-for', 'x-real-ip', 'forwarded', 'via',
  'x-forwarded-proto', 'x-forwarded-host', 'x-forwarded-port',
  // CDN 的客户端 IP / 地理信息
  'cf-connecting-ip', 'cf-connecting-ipv6', 'cf-ipcountry', 'cf-ray', 'cf-visitor',
  'true-client-ip',
  'x-amz-cf-id', 'cloudfront-viewer-country', 'cloudfront-is-mobile-viewer',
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
const norm = (ip?: string) => (ip || '').trim().replace(/^::ffff:/, '')

function resolveClientIp(h: Record<string, any>, remote: string) {
  // 连接不是来自可信代理：不采信任何代理头
  if (!TRUSTED.length || !TRUSTED.includes(remote)) {
    return { ip: remote, via: 'socket' }
  }
  // 指定了 CDN 专用头，优先使用
  if (CLIENT_IP_HEADER && h[CLIENT_IP_HEADER]) {
    return { ip: norm(String(h[CLIENT_IP_HEADER])), via: CLIENT_IP_HEADER }
  }
  // XFF 从右往左跳过可信代理，第一个不可信的就是客户端
  const chain = String(h['x-forwarded-for'] || '').split(',').map(norm).filter(Boolean)
  for (let i = chain.length - 1; i >= 0; i--) {
    const hop = chain[i]
    if (hop && !TRUSTED.includes(hop)) return { ip: hop, via: 'x-forwarded-for' }
  }
  return { ip: chain[0] || remote, via: chain.length ? 'x-forwarded-for' : 'socket' }
}

const chunkLen = (c: any) =>
  c == null ? 0 : typeof c === 'string' ? Buffer.byteLength(c) : (c.byteLength ?? c.length ?? 0)

// ================= 中间件 =================
export default defineEventHandler((event) => {
  const path = event.path
  if (SKIP.some(r => r.test(path))) return

  const req = event.node.req
  const res = event.node.res
  const h = req.headers
  const start = process.hrtime.bigint()

  // ---- trace：沿用合法的 traceparent，否则新建；spanId 每个请求都新生成 ----
  const incoming = parseTraceparent(h['traceparent'])
  const ctx: TraceCtx = {
    traceId: incoming?.traceId ?? newTraceId(),
    spanId: newSpanId(),
    parentSpanId: incoming?.parentSpanId ?? null,
  }
  setResponseHeader(event, 'x-request-id', ctx.traceId)
  setResponseHeader(event, 'traceresponse', `00-${ctx.traceId}-${ctx.spanId}-01`)

  // 客户端自带的 x-request-id：校验后仅作附加字段，不作主键
  const rawReqId = h['x-request-id']
  const clientReqId = typeof rawReqId === 'string' && ID_RE.test(rawReqId) ? rawReqId : null

  // ---- 来源 ----
  const remote = norm(req.socket.remoteAddress)
  const client = resolveClientIp(h, remote)
  ctx.clientIp = client.ip
  event.context.trace = ctx
  event.context.clientIp = client.ip

  // 后续所有异步代码都能通过 currentTrace() 读到
  traceStore.enterWith(ctx)

  // ---- 设备标识 ----
  const rawDid = (h['x-device-id'] as string) || getCookie(event, 'did') || ''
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
    headers[k] = Array.isArray(v) ? v.map(x => x.slice(0, MAX_HEADER_LEN)) : String(v).slice(0, MAX_HEADER_LEN)
  }

  // ---- 统计响应字节数 ----
  let bytesOut = 0
  const origWrite = res.write.bind(res) as any
  const origEnd = res.end.bind(res) as any
  ;(res as any).write = (chunk: any, ...a: any[]) => { bytesOut += chunkLen(chunk); return origWrite(chunk, ...a) }
  ;(res as any).end = (chunk?: any, ...a: any[]) => {
    if (typeof chunk !== 'function') bytesOut += chunkLen(chunk)
    return origEnd(chunk, ...a)
  }

  const safePath = redactUrl(path)
  // 事件回调里 store 可能丢失，显式带上 trace 字段
  const base = () => ({ traceId: ctx.traceId, spanId: ctx.spanId, user: ctx.userId ?? null })

  // ---- 请求开始：进程崩溃或请求卡死时至少有这一条 ----
  log.info('request.start', {
    ...base(),
    method: req.method,
    path: safePath,
    httpVersion: req.httpVersion,
    client: { ip: client.ip, via: client.via, socket: remote, port: req.socket.remotePort },
    device: { id: deviceId, fp },
    clientReqId,
    parentSpanId: ctx.parentSpanId,
    headers,
  })

  // ---- 请求结束 ----
  res.once('close', () => {
    ctx.userId = (event.context as any).user?.id ?? ctx.userId
    log.info('request.end', {
      ...base(),
      method: req.method,
      path: safePath,
      status: res.statusCode,
      aborted: !res.writableFinished,        // 客户端中途断开
      durationMs: Math.round(Number(process.hrtime.bigint() - start) / 1e4) / 100,
      bytesIn: Number(h['content-length']) || 0,
      bytesOut,
      client: { ip: client.ip },
      // 认证通过后的设备标识；为空说明只是客户端自称的 device id
      device: { verifiedId: (event.context as any).device?.publicId ?? null },
    })
  })
})