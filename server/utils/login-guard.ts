import { eq } from 'drizzle-orm'
import { lockMinutesFor, lockRemainingSec } from './login-policy'

/**
 * 登录失败计数与锁定。
 *
 * 账号维度的计数落库（重启不丢、跨 IP 累计）；IP 维度只在内存里做验证码门槛，
 * 避免数据库写放大。锁定时长按 lockMinutesFor 指数退避。
 */
const IP_WINDOW_MS = 15 * 60_000
const MAX_IP_ENTRIES = 20_000

interface IpEntry {
  count: number
  firstAt: number
}

const ipFailures = new Map<string, IpEntry>()

function sweep(now: number) {
  if (ipFailures.size < MAX_IP_ENTRIES) {
    for (const [key, entry] of ipFailures) {
      if (now - entry.firstAt > IP_WINDOW_MS) ipFailures.delete(key)
    }
    return
  }

  const sorted = [...ipFailures.entries()].sort((a, b) => a[1].firstAt - b[1].firstAt)
  for (let i = 0; i < sorted.length / 2; i++) ipFailures.delete(sorted[i][0])
}

export function ipFailureCount(ip: string): number {
  const entry = ipFailures.get(ip)
  if (!entry) return 0
  if (Date.now() - entry.firstAt > IP_WINDOW_MS) {
    ipFailures.delete(ip)
    return 0
  }
  return entry.count
}

export function recordIpFailure(ip: string) {
  const now = Date.now()
  sweep(now)

  const entry = ipFailures.get(ip)
  if (!entry || now - entry.firstAt > IP_WINDOW_MS) {
    ipFailures.set(ip, { count: 1, firstAt: now })
    return
  }

  entry.count += 1
}

export function resetIpFailures(ip: string) {
  ipFailures.delete(ip)
}

function asDate(value: unknown): Date | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(Number(value))
  return Number.isNaN(date.getTime()) ? null : date
}

export function lockedUntilOf(row: Record<string, any> | null | undefined): Date | null {
  return asDate(row?.lockedUntil)
}

export function totpLockedUntilOf(row: Record<string, any> | null | undefined): Date | null {
  return asDate(row?.totpLockedUntil)
}

function nextFailure(count: unknown, lockedUntil: unknown, now: number) {
  const previous = Number(count ?? 0)
  const locked = asDate(lockedUntil)
  // 上一轮锁定已经过期：重新计数，避免旧失败把新一次手滑放大成 15 分钟。
  const base = locked && locked.getTime() <= now ? 0 : previous
  const failures = base + 1
  const minutes = lockMinutesFor(failures)
  const until = minutes > 0 ? new Date(now + minutes * 60_000) : null

  return { failures, minutes, until }
}

export async function registerLoginFailure(row: Record<string, any>) {
  const now = Date.now()
  const { failures, until } = nextFailure(row.failedLoginCount, row.lockedUntil, now)

  await db
    .update(tables.users)
    .set({
      failedLoginCount: failures,
      ...(until ? { lockedUntil: until } : {}),
    })
    .where(eq(tables.users.id, row.id))

  return { failures, lockedUntil: until, retryAfterSec: until ? lockRemainingSec(until, now) : 0 }
}

export async function clearLoginFailures(row: Record<string, any>) {
  await db
    .update(tables.users)
    .set({ failedLoginCount: 0, lockedUntil: null })
    .where(eq(tables.users.id, row.id))
}

export async function registerTotpFailure(row: Record<string, any>) {
  const now = Date.now()
  const { failures, until } = nextFailure(row.totpFailedCount, row.totpLockedUntil, now)

  await db
    .update(tables.users)
    .set({
      totpFailedCount: failures,
      ...(until ? { totpLockedUntil: until } : {}),
    })
    .where(eq(tables.users.id, row.id))

  return { failures, lockedUntil: until, retryAfterSec: until ? lockRemainingSec(until, now) : 0 }
}

export async function clearTotpFailures(row: Record<string, any>) {
  await db
    .update(tables.users)
    .set({ totpFailedCount: 0, totpLockedUntil: null })
    .where(eq(tables.users.id, row.id))
}
