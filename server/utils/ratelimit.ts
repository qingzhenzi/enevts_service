import type { H3Event } from 'h3'

interface Bucket {
  tokens: number
  updatedAt: number
}

/**
 * 进程内令牌桶。
 *
 * 单实例够用；多实例部署时每个实例各算一份，需要共享额度就要换 Redis/网关限流。
 * 这里的目标是挡住"无效令牌刷库"和"单设备打爆写库"，不是精确计费。
 */
const buckets = new Map<string, Bucket>()
const MAX_BUCKETS = 20_000
const IDLE_MS = 10 * 60_000
let lastSweep = 0

function sweep(now: number) {
  if (now - lastSweep < 60_000 && buckets.size < MAX_BUCKETS) return
  lastSweep = now

  const cutoff = now - IDLE_MS
  for (const [key, bucket] of buckets) {
    if (bucket.updatedAt < cutoff) buckets.delete(key)
  }

  if (buckets.size >= MAX_BUCKETS) {
    const sorted = [...buckets.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)
    for (let i = 0; i < sorted.length / 2; i++) buckets.delete(sorted[i][0])
  }
}

export interface RateLimitOptions {
  key: string
  /** 桶容量，也就是允许的突发量 */
  capacity: number
  /** 每秒补充的令牌数，例如 120/min = 2 */
  refillPerSec: number
  cost?: number
}

export function consumeRateLimit(options: RateLimitOptions) {
  const { key, capacity, refillPerSec, cost = 1 } = options
  const now = Date.now()
  sweep(now)

  let bucket = buckets.get(key)
  if (!bucket) {
    bucket = { tokens: capacity, updatedAt: now }
    buckets.set(key, bucket)
  } else {
    const elapsedSec = (now - bucket.updatedAt) / 1000
    bucket.tokens = Math.min(capacity, bucket.tokens + elapsedSec * refillPerSec)
    bucket.updatedAt = now
  }

  if (bucket.tokens < cost) {
    const deficit = cost - bucket.tokens
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec: Math.max(1, Math.ceil(deficit / refillPerSec)),
    }
  }

  bucket.tokens -= cost
  return { allowed: true, remaining: Math.floor(bucket.tokens), retryAfterSec: 0 }
}

/** 超限直接抛 429，并带上 Retry-After */
export function enforceRateLimit(event: H3Event, options: RateLimitOptions) {
  const result = consumeRateLimit(options)
  if (!result.allowed) {
    setResponseHeader(event, 'retry-after', result.retryAfterSec)
    throw createError({
      statusCode: 429,
      statusMessage: 'Too Many Requests',
      message: 'Too Many Requests',
      data: { code: 'rate_limited', retryAfterSec: result.retryAfterSec },
    })
  }
  return result
}
