/**
 * 客户端 IP 解析：可信代理(CIDR) + IP 校验 + CDN 专用头 + 源站校验 + 完整链路记录
 *
 * ── 信任模型（按顺序） ────────────────────────────────────────────────
 *  1. 只有「TCP 对端」命中 TRUSTED_PROXIES 时才读取任何转发头；
 *     否则 ip = 对端地址，所有转发头一律视为伪造（只记 flags，不采信）。
 *  2. 默认按 X-Forwarded-For 从右往左跳过可信节点，第一个不可信地址就是客户端。
 *  3. 配了 CLIENT_IP_HEADER（如 cf-connecting-ip）时，该头优先于 XFF，
 *     且必须是「恰好一个合法 IP」；多值、带垃圾、超长都视为无效。
 *  4. 配了 ORIGIN_VERIFY_* 时，CDN 头只有在请求带着 CDN 注入的密钥头时才采信。
 *  5. 任何一步校验失败都回退到更可信的来源（最终回退到对端地址），
 *     并在 flags 里留痕；绝不把未经校验的字符串写进 ip。
 *
 * ── 环境变量 ──────────────────────────────────────────────────────────
 *  TRUSTED_PROXIES        逗号/空白/换行分隔。支持：单个 IP、CIDR(v4/v6)、
 *                         关键字 loopback | linklocal | uniquelocal | private、
 *                         unix（对端地址为空，即应用监听在 unix socket 上）、
 *                         @/path/file（每行一个条目，# 开头为注释）。
 *                         留空 = 不信任任何代理，client.ip 恒为 TCP 对端。
 *                         拒绝 /0（等于信任全网，XFF 可被任意伪造）。
 *  CLIENT_IP_HEADER       可选。CDN 写入的「单个客户端 IP」头，如 cf-connecting-ip。
 *                         必须是 CDN 一定会覆盖的头；CDN 只在特定套餐/开关下才写的头
 *                         （如 CF 的 true-client-ip）会被客户端自带，不要用。
 *  ORIGIN_VERIFY_HEADER   可选。CDN 回源时注入的密钥头名，默认 x-origin-verify。
 *  ORIGIN_VERIFY_SECRET   可选。密钥，≥16 字符，逗号分隔可同时接受多个（轮换用）。
 */
import { BlockList, isIP } from 'node:net'
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingHttpHeaders } from 'node:http'

// ───────────────────────── 类型 ─────────────────────────

export type IpFlag =
  | 'untrusted-peer-forwarded' // 对端不可信却带了转发/CDN 头：伪造尝试，或 TRUSTED_PROXIES 漏配
  | 'no-socket-addr'           // 取不到对端地址
  | 'xff-invalid'              // XFF 可信区内出现非法条目
  | 'xff-too-long'             // XFF 条目过多，放弃解析
  | 'ip-header-missing'        // 配了 CLIENT_IP_HEADER，但请求里没有
  | 'ip-header-invalid'        // CLIENT_IP_HEADER 的值不是单个合法 IP
  | 'origin-unverified'        // 配了 ORIGIN_VERIFY_*，但密钥头缺失或不匹配

export interface ClientIp {
  /** 最终判定的客户端 IP（已规范化）；拿不到对端地址时为 null */
  ip: string | null
  /** ip 的来源：'socket' | 'x-forwarded-for' | CLIENT_IP_HEADER 的头名 */
  via: string
  /** 直连对端是否为可信代理（即转发头是否有资格被采信） */
  trusted: boolean
  /** 直连对端地址（TCP） */
  socket: string | null
  /** 已验证的路径：客户端 → 各级可信代理 → 对端；末项恒为 socket */
  chain: string[]
  /** 可疑/异常标记，正常请求为空数组 */
  flags: IpFlag[]
  /** 仅在配置了 ORIGIN_VERIFY_* 时出现 */
  originVerified?: boolean
}

export interface ClientIpConfig {
  trusted: IpMatcher
  header: string | null
  origin: { header: string; digests: Buffer[] } | null
  /** 启动时应当提示给运维的风险项 */
  warnings: string[]
}

// ───────────────────────── IP 解析 / 规范化 ─────────────────────────

const BRACKETED = /^\[([^\]]+)\](?::\d{1,5})?$/       // [v6] 或 [v6]:port
const V4_PORT = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/ // v4:port（Azure/IIS/CloudFront-Viewer-Address 等）
const V6_MAPPED = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/

/**
 * 把「可能带端口/方括号/引号/zone 的字符串」解析成规范化 IP；非法返回 null。
 * - IPv4 必须是严格点分十进制（拒绝 01.2.3.4、127.1、0x7f.1 这类歧义写法）
 * - IPv6 统一为小写压缩形式；IPv4-mapped（::ffff:a.b.c.d）还原成 IPv4
 */
export function parseIpAddress(input: unknown): string | null {
  if (typeof input !== 'string') return null
  let s = input.trim()
  if (s.length < 2 || s.length > 64) return null
  if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1).trim() // RFC 7239 风格
  const b = BRACKETED.exec(s)
  if (b) s = b[1]!
  else {
    const p = V4_PORT.exec(s)
    if (p) s = p[1]!
  }
  if (s.includes(':')) {
    const z = s.indexOf('%') // IPv6 zone id（fe80::1%eth0）
    if (z > 0) s = s.slice(0, z)
  }
  switch (isIP(s)) {
    case 4: return s
    case 6: return canonV6(s)
    default: return null
  }
}

function canonV6(s: string): string {
  let host: string
  try { host = new URL(`http://[${s}]/`).hostname.slice(1, -1) } catch { return s.toLowerCase() }
  const m = V6_MAPPED.exec(host)
  if (!m) return host
  const hi = parseInt(m[1]!, 16)
  const lo = parseInt(m[2]!, 16)
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
}

// ───────────────────────── CIDR 匹配 ─────────────────────────

const KEYWORDS: Record<string, string[]> = {
  loopback: ['127.0.0.0/8', '::1/128'],
  linklocal: ['169.254.0.0/16', 'fe80::/10'],
  uniquelocal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
}
KEYWORDS.private = [...KEYWORDS.loopback!, ...KEYWORDS.linklocal!, ...KEYWORDS.uniquelocal!]

export class IpMatcher {
  /** 规范化后的规则文本，用于启动日志 */
  readonly rules: string[] = []
  readonly warnings: string[] = []
  /** 对端地址为空（unix socket）时是否视为可信 */
  unix = false
  private readonly bl = new BlockList()

  get size(): number { return this.rules.length }

  /** ip 必须是 parseIpAddress 的输出（规范化形式） */
  has(ip: string): boolean {
    const f = isIP(ip)
    return f !== 0 && this.bl.check(ip, f === 4 ? 'ipv4' : 'ipv6')
  }

  add(token: string): void {
    const t = token.trim()
    if (!t) return
    const lower = t.toLowerCase()
    if (lower === 'unix') { this.unix = true; this.rules.push('unix'); return }
    const kw = KEYWORDS[lower]
    if (kw) { for (const k of kw) this.addNet(k); this.rules.push(lower); return }
    this.addNet(t)
    this.rules.push(t)
  }

  private addNet(entry: string): void {
    const slash = entry.indexOf('/')
    const ipPart = slash === -1 ? entry : entry.slice(0, slash)
    const fam = isIP(ipPart)
    if (!fam) throw new Error(`TRUSTED_PROXIES: 无效的 IP/CIDR "${entry}"`)

    if (slash === -1) {
      const norm = parseIpAddress(ipPart)!
      this.bl.addAddress(norm, isIP(norm) === 4 ? 'ipv4' : 'ipv6')
      return
    }
    const pfx = entry.slice(slash + 1)
    if (!/^\d{1,3}$/.test(pfx)) throw new Error(`TRUSTED_PROXIES: 无效的前缀长度 "${entry}"`)
    const prefix = Number(pfx)
    if (prefix > (fam === 4 ? 32 : 128)) throw new Error(`TRUSTED_PROXIES: 前缀长度越界 "${entry}"`)
    if (prefix === 0) throw new Error(`TRUSTED_PROXIES: 拒绝 "${entry}"，/0 等于信任所有来源，XFF 可被任意伪造`)
    if (fam === 6 && /^::ffff:/i.test(ipPart)) {
      throw new Error(`TRUSTED_PROXIES: "${entry}" 请改写成 IPv4 CIDR，不要用 IPv4-mapped 写法`)
    }
    if ((fam === 4 && prefix < 8) || (fam === 6 && prefix < 16)) {
      this.warnings.push(`TRUSTED_PROXIES 含范围很大的网段 "${entry}"，请确认确实都是你的代理`)
    }
    this.bl.addSubnet(ipPart, prefix, fam === 4 ? 'ipv4' : 'ipv6')
  }
}

const PRIVATE = new IpMatcher()
PRIVATE.add('private')

/** 回环 / 链路本地 / 内网地址（用于识别「代理网段没配进 TRUSTED_PROXIES」） */
export function isPrivateIp(ip: string | null | undefined): boolean {
  const p = parseIpAddress(ip)
  return p !== null && PRIVATE.has(p)
}

// ───────────────────────── 配置加载 ─────────────────────────

const splitList = (s: string | undefined) => (s ?? '').split(/[\s,]+/).filter(Boolean)
const sha256 = (s: string) => createHash('sha256').update(s).digest()
const HEADER_NAME = /^[a-z0-9-]+$/

/** 配置有误直接抛错（启动即失败）：安全配置宁可起不来，也不要悄悄失效 */
export function loadClientIpConfig(
  env: Record<string, string | undefined> = process.env,
): ClientIpConfig {
  const warnings: string[] = []

  const trusted = new IpMatcher()
  for (const tok of splitList(env.TRUSTED_PROXIES)) {
    if (tok.startsWith('@')) {
      const text = readFileSync(tok.slice(1), 'utf8')
      for (const line of text.split(/\r?\n/)) {
        for (const x of splitList(line.replace(/#.*$/, ''))) trusted.add(x)
      }
    } else {
      trusted.add(tok)
    }
  }
  warnings.push(...trusted.warnings)

  let header = (env.CLIENT_IP_HEADER ?? '').trim().toLowerCase() || null
  if (header && !HEADER_NAME.test(header)) throw new Error(`CLIENT_IP_HEADER 不是合法的头名: "${header}"`)
  if (header === 'x-forwarded-for') {
    warnings.push('CLIENT_IP_HEADER=x-forwarded-for 会被忽略：XFF 是多值链，默认已按「从右往左跳过可信节点」处理，无需配置')
    header = null
  }

  let origin: ClientIpConfig['origin'] = null
  const ovName = (env.ORIGIN_VERIFY_HEADER ?? '').trim().toLowerCase()
  const ovSecrets = splitList(env.ORIGIN_VERIFY_SECRET)
  if (ovName || ovSecrets.length) {
    const name = ovName || 'x-origin-verify'
    if (!HEADER_NAME.test(name)) throw new Error(`ORIGIN_VERIFY_HEADER 不是合法的头名: "${name}"`)
    if (name === header) throw new Error('ORIGIN_VERIFY_HEADER 不能与 CLIENT_IP_HEADER 相同')
    if (!ovSecrets.length) throw new Error('设置了 ORIGIN_VERIFY_HEADER 但缺少 ORIGIN_VERIFY_SECRET')
    if (ovSecrets.some(s => s.length < 16)) throw new Error('ORIGIN_VERIFY_SECRET 每个至少 16 个字符（建议 openssl rand -hex 32）')
    origin = { header: name, digests: ovSecrets.map(sha256) }
  }

  if (header && trusted.size === 0) {
    warnings.push('已设置 CLIENT_IP_HEADER，但 TRUSTED_PROXIES 为空：该头永远不会被采信')
  }
  if (header && !origin) {
    warnings.push('已设置 CLIENT_IP_HEADER 但未配置 ORIGIN_VERIFY_*：应用层无法确认请求确实经过 CDN，必须在网络层锁死源站（防火墙 / Tunnel / mTLS）')
  }

  return { trusted, header, origin, warnings }
}

// ───────────────────────── 解析 ─────────────────────────

const MAX_XFF_HOPS = 32
const FORWARDING_HEADERS = [
  'x-forwarded-for', 'x-real-ip', 'forwarded', 'cf-connecting-ip',
  'true-client-ip', 'x-client-ip', 'x-cluster-client-ip',
]

const joinHeader = (v: string | string[] | undefined) => (Array.isArray(v) ? v.join(',') : v)

/**
 * 只取逗号分隔串「最右边」的 max 项（保持从左到右的顺序），不切分整条头：
 * CDN 会把客户端自带的 XFF 原样透传，超长恶意头不能让我们做 O(头长度) 的工作。
 * more=true 表示左侧还有没看的条目。
 */
function tailEntries(s: string, max: number): { list: string[]; more: boolean } {
  const list: string[] = []
  let end = s.length
  while (list.length < max) {
    const i = end === 0 ? -1 : s.lastIndexOf(',', end - 1)
    list.push(s.slice(i + 1, end))
    if (i === -1) return { list: list.reverse(), more: false }
    end = i
  }
  return { list: list.reverse(), more: true }
}

function verifyOrigin(o: NonNullable<ClientIpConfig['origin']>, h: IncomingHttpHeaders): boolean {
  const got = h[o.header]
  if (typeof got !== 'string') return false // 缺失，或重复发送导致被拼接成数组
  const d = sha256(got) // 先哈希再比较：定长 + 恒定时间，不泄露密钥长度/内容
  let ok = false
  for (const x of o.digests) if (timingSafeEqual(d, x)) ok = true // 不短路
  return ok
}

function hasForwardingHeaders(cfg: ClientIpConfig, h: IncomingHttpHeaders): boolean {
  return FORWARDING_HEADERS.some(k => h[k] !== undefined) || (!!cfg.header && h[cfg.header] !== undefined)
}

/**
 * @param h              Node 的 req.headers（键已小写）
 * @param remoteAddress  req.socket.remoteAddress
 */
export function resolveClientIp(
  cfg: ClientIpConfig,
  h: IncomingHttpHeaders,
  remoteAddress: string | undefined,
): ClientIp {
  const flags: IpFlag[] = []
  const socket = parseIpAddress(remoteAddress)
  const peerTrusted = socket ? cfg.trusted.has(socket) : cfg.trusted.unix
  if (!socket && !peerTrusted) flags.push('no-socket-addr')

  // 规则 1：对端不可信 → 不采信任何转发头
  if (!peerTrusted) {
    if (hasForwardingHeaders(cfg, h)) flags.push('untrusted-peer-forwarded')
    return { ip: socket, via: 'socket', trusted: false, socket, chain: socket ? [socket] : [], flags }
  }

  // 规则 2：XFF 从右往左，跳过可信节点，第一个不可信地址即客户端
  const xff = joinHeader(h['x-forwarded-for'])
  const { list: entries, more } = xff ? tailEntries(xff, MAX_XFF_HOPS) : { list: [], more: false }
  const hops: string[] = [] // 近 → 远
  let client: string | null = null
  let i = entries.length - 1
  for (; i >= 0; i--) {
    const ip = parseIpAddress(entries[i])
    if (!ip) { flags.push('xff-invalid'); break }
    if (cfg.trusted.has(ip)) { hops.push(ip); continue }
    client = ip
    break
  }
  if (client === null && i < 0 && hops.length > 0) {
    // 看到的全是可信节点：左侧若还有没看的条目，就不能断言「全是内网」，放弃；
    // 否则是纯内网调用，取最左一个
    if (more) flags.push('xff-too-long')
    else client = hops.pop()!
  }

  // 规则 4：源站校验（先算好，规则 3 要用）
  let originOk: boolean | undefined
  if (cfg.origin) {
    originOk = verifyOrigin(cfg.origin, h)
    if (!originOk) flags.push('origin-unverified')
  }

  // 规则 3：CDN 专用头（优先于 XFF）
  let ip = client
  let via = 'x-forwarded-for'
  if (cfg.header) {
    const raw = h[cfg.header]
    if (raw === undefined) {
      flags.push('ip-header-missing')
    } else if (originOk !== false) {
      const v = parseIpAddress(joinHeader(raw)) // 多值会带逗号 → 解析失败
      if (v) { ip = v; via = cfg.header } else flags.push('ip-header-invalid')
    }
  }
  if (!ip) { ip = socket; via = 'socket' } // 规则 5：回退

  // 路径：[最终 ip, XFF 判定的客户端, 各级可信代理(远→近), 对端]，相邻去重
  const chain: string[] = []
  const add = (x: string | null | undefined) => {
    if (x && chain[chain.length - 1] !== x) chain.push(x)
  }
  if (via !== 'socket') add(ip)
  add(client)
  for (let j = hops.length - 1; j >= 0; j--) add(hops[j])
  add(socket)

  const out: ClientIp = { ip, via, trusted: true, socket, chain, flags }
  if (originOk !== undefined) out.originVerified = originOk
  return out
}

/** 启动日志用：配置摘要（不含密钥） */
export function describeClientIpConfig(cfg: ClientIpConfig) {
  return {
    trustedProxies: cfg.trusted.rules,
    trustUnixSocket: cfg.trusted.unix,
    clientIpHeader: cfg.header,
    originVerifyHeader: cfg.origin?.header ?? null,
  }
}