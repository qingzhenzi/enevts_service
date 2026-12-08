import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { H3Event } from 'h3'

const TIMESTAMP_WINDOW_SEC = Number(process.env.DEVICE_HMAC_WINDOW_SEC) || 300
const NONCE_TTL_MS = 10 * 60_000
const NONCE_MAX = 20_000

/** 不依赖 h3 运行时，方便纯逻辑测试；Nitro 的 event 有 node.req.headers */
function readHeader(event: H3Event, name: string): string | undefined {
  const node = (event as any).node
  if (node?.req?.headers) return node.req.headers[name]
  const headers = (event as any).headers
  if (typeof headers?.get === 'function') return headers.get(name)
  return undefined
}

/**
 * 防重放：已用过的 nonce 在时间窗内拒绝。
 * 进程内存储，单实例有效；多实例部署需要共享存储或交给网关。
 */
const seenNonces = new Map<string, number>()
let lastSweep = 0

function sweepNonces(now: number) {
  if (now - lastSweep < 60_000 && seenNonces.size < NONCE_MAX) return
  lastSweep = now

  for (const [key, expiresAt] of seenNonces) {
    if (expiresAt <= now) seenNonces.delete(key)
  }

  if (seenNonces.size >= NONCE_MAX) {
    const sorted = [...seenNonces.entries()].sort((a, b) => a[1] - b[1])
    for (let i = 0; i < sorted.length / 2; i++) seenNonces.delete(sorted[i][0])
  }
}

/**
 * 待签名串：方法、完整路径（含 query）、时间戳、nonce、请求体 sha256。
 * 设备端必须用同样的顺序和分隔符构造。
 */
export function signaturePayload(event: H3Event, timestamp: string, nonce: string, rawBody: string) {
  const bodyHash = createHash('sha256').update(rawBody, 'utf8').digest('hex')
  return `${event.method}\n${event.path}\n${timestamp}\n${nonce}\n${bodyHash}`
}

export function verifyDeviceSignature(
  event: H3Event,
  deviceId: number,
  secret: string,
  rawBody: string,
): boolean {
  const timestamp = (readHeader(event, 'x-timestamp') ?? '').trim()
  const nonce = (readHeader(event, 'x-nonce') ?? '').trim()
  const signature = (readHeader(event, 'x-signature') ?? '').trim().toLowerCase()

  if (!/^\d{10}$/.test(timestamp)) return false
  if (!/^[A-Za-z0-9._~-]{8,128}$/.test(nonce)) return false
  if (!/^[0-9a-f]{64}$/.test(signature)) return false

  const nowSec = Math.floor(Date.now() / 1000)
  if (Math.abs(nowSec - Number(timestamp)) > TIMESTAMP_WINDOW_SEC) return false

  const nonceKey = `${deviceId}:${nonce}`
  if (seenNonces.has(nonceKey)) return false

  const expected = createHmac('sha256', secret)
    .update(signaturePayload(event, timestamp, nonce, rawBody), 'utf8')
    .digest()
  const provided = Buffer.from(signature, 'hex')

  if (provided.length !== expected.length) return false
  if (!timingSafeEqual(provided, expected)) return false

  // 验签通过后才记录 nonce，避免无效签名把集合刷满
  const now = Date.now()
  sweepNonces(now)
  seenNonces.set(nonceKey, now + NONCE_TTL_MS)
  return true
}
