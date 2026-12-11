import type { H3Event } from 'h3'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'

/**
 * 本地账号登录支撑：邮箱/用户名查用户、短时「待二次验证」cookie、登录落地。
 *
 * 会话本身仍由 nuxt-auth-utils 的 replaceUserSession 封装（用 NUXT_APP_SECRET 密封）。
 */
const PENDING_COOKIE = 'evt_pending_login'
const PENDING_TTL_SEC = 300

function appSecret(): string {
  const secret = process.env.NUXT_APP_SECRET
  if (!secret) throw new Error('NUXT_APP_SECRET 未设置')
  return secret
}

function pendingSignature(userId: number, expiresAt: number) {
  return createHmac('sha256', appSecret())
    .update(`pending-login:${userId}:${expiresAt}`)
    .digest('hex')
}

/** 密码校验通过但还差 TOTP 时，发一个 5 分钟、带签名的待验证 cookie。 */
export function setPendingLogin(event: H3Event, userId: number) {
  const expiresAt = Math.floor(Date.now() / 1000) + PENDING_TTL_SEC
  const token = `${userId}.${expiresAt}.${pendingSignature(userId, expiresAt)}`

  setCookie(event, PENDING_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: PENDING_TTL_SEC,
  })

  return expiresAt
}

export function readPendingLogin(event: H3Event): number | null {
  const raw = getCookie(event, PENDING_COOKIE)
  if (!raw) return null

  const [idPart, expPart, sig] = raw.split('.')
  const userId = Number(idPart)
  const expiresAt = Number(expPart)
  if (!Number.isSafeInteger(userId) || !Number.isSafeInteger(expiresAt)) return null
  if (expiresAt < Math.floor(Date.now() / 1000)) return null

  const expected = Buffer.from(pendingSignature(userId, expiresAt))
  const actual = Buffer.from(String(sig ?? ''))
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null

  return userId
}

export function clearPendingLogin(event: H3Event) {
  deleteCookie(event, PENDING_COOKIE, { path: '/' })
}

/** 邮箱或用户名（不区分大小写）查本地可密码登录的用户。 */
export async function findPasswordUser(login: string) {
  const normalized = login.trim().toLowerCase()
  if (!normalized) return null

  const rows = await db
    .select()
    .from(tables.users)
    .where(and(
      sql`(lower(${tables.users.email}) = ${normalized} or lower(${tables.users.username}) = ${normalized})`,
    ))
    .limit(1)

  return rows[0] ?? null
}

export async function findAuthUserById(id: number) {
  const rows = await db
    .select()
    .from(tables.users)
    .where(eq(tables.users.id, id))
    .limit(1)

  return rows[0] ?? null
}

/** 登录成功：刷新 lastLoginAt 并写会话。 */
export async function completeLogin(event: H3Event, row: Record<string, any>) {
  await db
    .update(tables.users)
    .set({ lastLoginAt: new Date() })
    .where(eq(tables.users.id, row.id))

  const user = toAppUser(row)
  await replaceUserSession(event, { user })
  clearPendingLogin(event)

  return user
}

export function requireAppSecret() {
  return appSecret()
}
