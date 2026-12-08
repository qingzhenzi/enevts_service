import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { consumeRateLimit } from '../../server/utils/ratelimit'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('token bucket', () => {
  it('allows up to capacity then rejects with retry-after', () => {
    const key = `bucket-${Math.random()}`

    expect(consumeRateLimit({ key, capacity: 2, refillPerSec: 1 }).allowed).toBe(true)
    expect(consumeRateLimit({ key, capacity: 2, refillPerSec: 1 }).allowed).toBe(true)

    const blocked = consumeRateLimit({ key, capacity: 2, refillPerSec: 1 })
    expect(blocked.allowed).toBe(false)
    expect(blocked.retryAfterSec).toBe(1)
  })

  it('refills over time', () => {
    const key = `bucket-${Math.random()}`

    expect(consumeRateLimit({ key, capacity: 1, refillPerSec: 1 }).allowed).toBe(true)
    expect(consumeRateLimit({ key, capacity: 1, refillPerSec: 1 }).allowed).toBe(false)

    vi.advanceTimersByTime(1_000)
    expect(consumeRateLimit({ key, capacity: 1, refillPerSec: 1 }).allowed).toBe(true)
  })

  it('keeps buckets independent', () => {
    const a = `bucket-a-${Math.random()}`
    const b = `bucket-b-${Math.random()}`

    expect(consumeRateLimit({ key: a, capacity: 1, refillPerSec: 1 }).allowed).toBe(true)
    expect(consumeRateLimit({ key: a, capacity: 1, refillPerSec: 1 }).allowed).toBe(false)
    expect(consumeRateLimit({ key: b, capacity: 1, refillPerSec: 1 }).allowed).toBe(true)
  })
})
