import type { H3Event } from 'h3'
import { and, eq, sql } from 'drizzle-orm'
import { I18N_LOCALE_COOKIE, LOCALE_COOKIE_MAX_AGE } from '../../shared/i18n'

export type OAuthUserProfile =
  Pick<AppUser, 'provider' | 'name' | 'email'>
  & Partial<Pick<AppUser, 'avatar' | 'locale' | 'timezone' | 'phone'>>
  & { externalId: string }

export type UserProfilePatch =
  Partial<Pick<AppUser, 'username' | 'locale' | 'timezone' | 'phone'>>

export const USER_ROLES = ['user', 'admin'] as const

export function isUserRole(value: unknown): value is UserRole {
  return typeof value === 'string' && (USER_ROLES as readonly string[]).includes(value)
}

/**
 * ADMIN_EMAILS 里的账号登录后强制为管理员。
 * 这是引导第一个管理员的入口：没人能在后台给自己发权限。
 */
export function isBootstrapAdmin(email?: string | null) {
  if (!email) return false
  const allowed = (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
  return allowed.includes(email.toLowerCase())
}

function externalKey(id: string) {
  const index = id.indexOf(':')
  if (index === -1) return null

  return {
    provider: id.slice(0, index),
    externalId: id.slice(index + 1),
  }
}

async function findUserRow(provider: string, externalId: string) {
  const rows = await db
    .select()
    .from(tables.users)
    .where(and(
      eq(tables.users.provider, provider),
      eq(tables.users.externalId, externalId),
    ))
    .limit(1)

  return rows[0]
}

export function toAppUser(row: Record<string, any>): AppUser {
  return {
    id: `${row.provider}:${row.externalId}`,
    dbId: row.id,
    username: row.username,
    provider: row.provider as AppUser['provider'],
    name: row.name ?? row.username,
    email: row.email ?? '',
    avatar: row.avatar ?? null,
    role: (row.role ?? 'user') as UserRole,
    locale: row.locale ?? null,
    timezone: row.timezone ?? null,
    phone: row.phone ?? null,
    phoneVerified: Boolean(row.phoneVerified),
  }
}

export function isUniqueViolation(err: any) {
  const code = err?.code ?? err?.cause?.code
  return code === 'SQLITE_CONSTRAINT_UNIQUE'
    || code === '23505'
    || /unique constraint|UNIQUE constraint failed/i.test(String(err?.message ?? ''))
}

export async function findUserById(id: string): Promise<AppUser | null> {
  const key = externalKey(id)
  if (!key) return null

  const row = await findUserRow(key.provider, key.externalId)
  return row ? toAppUser(row) : null
}

/**
 * 登录时把 OAuth 用户落到本地 users 表。
 * locale / timezone / phone 只在新用户首次写入时使用 OAuth 数据；
 * 已存在用户保留自己的设置（包括主动清空后的状态）。
 */
export async function upsertOAuthUser(profile: OAuthUserProfile): Promise<AppUser> {
  const values = {
    username: `${profile.provider}:${profile.externalId}`,
    provider: profile.provider,
    externalId: profile.externalId,
    name: profile.name,
    email: profile.email,
    avatar: profile.avatar ?? null,
    role: isBootstrapAdmin(profile.email) ? 'admin' as const : 'user' as const,
    locale: profile.locale ?? null,
    timezone: profile.timezone ?? null,
    phone: profile.phone ?? null,
    phoneVerified: false,
  }

  const inserted = await db
    .insert(tables.users)
    .values(values)
    .onConflictDoNothing({ target: [tables.users.provider, tables.users.externalId] })
    .returning()

  if (inserted[0]) return toAppUser(inserted[0])

  const existing = await findUserRow(profile.provider, profile.externalId)
  if (!existing) {
    throw createError({ statusCode: 503, message: '登录用户写入失败，请重试' })
  }

  const updates: Record<string, unknown> = {
    name: profile.name || existing.name,
    email: profile.email || existing.email,
  }
  if (profile.avatar) updates.avatar = profile.avatar
  // 环境变量里配置的管理员每次登录都会被纠正回来
  if (isBootstrapAdmin(profile.email) && existing.role !== 'admin') {
    updates.role = 'admin'
  }

  await db
    .update(tables.users)
    .set(updates)
    .where(eq(tables.users.id, existing.id))

  return toAppUser({ ...existing, ...updates })
}

export async function updateUserProfile(user: AppUser, patch: UserProfilePatch): Promise<AppUser> {
  const key = externalKey(user.id)
  if (!key) {
    throw createError({ statusCode: 400, message: '无效的用户标识' })
  }

  const updates: Record<string, unknown> = {}

  if (patch.username !== undefined) updates.username = patch.username
  if (patch.locale !== undefined) updates.locale = patch.locale
  if (patch.timezone !== undefined) updates.timezone = patch.timezone
  if (patch.phone !== undefined) {
    updates.phone = patch.phone
    updates.phoneVerified = false
  }

  if (Object.keys(updates).length === 0) return user

  let existing = await findUserRow(key.provider, key.externalId)

  if (!existing) {
    try {
      const inserted = await db.insert(tables.users).values({
        username: patch.username ?? user.username ?? user.id,
        provider: key.provider,
        externalId: key.externalId,
        name: user.name,
        email: user.email,
        avatar: user.avatar ?? null,
        role: user.role ?? 'user',
        locale: patch.locale !== undefined ? patch.locale : (user.locale ?? null),
        timezone: patch.timezone !== undefined ? patch.timezone : (user.timezone ?? null),
        phone: patch.phone !== undefined ? patch.phone : (user.phone ?? null),
        phoneVerified: patch.phone !== undefined ? false : (user.phoneVerified ?? false),
      }).onConflictDoNothing({
        target: [tables.users.provider, tables.users.externalId],
      }).returning()

      if (inserted[0]) return toAppUser(inserted[0])
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw createError({ statusCode: 409, message: 'username 已被占用' })
      }
      throw err
    }

    existing = await findUserRow(key.provider, key.externalId)
    if (!existing) {
      throw createError({ statusCode: 503, message: '用户资料写入失败，请重试' })
    }
  }

  try {
    await db
      .update(tables.users)
      .set(updates)
      .where(eq(tables.users.id, existing.id))
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw createError({ statusCode: 409, message: 'username 已被占用' })
    }
    throw err
  }

  return toAppUser({ ...existing, ...updates })
}

export function setI18nLocaleCookie(event: H3Event, locale?: string | null) {
  setCookie(event, I18N_LOCALE_COOKIE, resolveSupportedLocale(locale), {
    path: '/',
    sameSite: 'lax',
    maxAge: LOCALE_COOKIE_MAX_AGE,
  })
}

// ================= 管理员 =================

export async function findUserRowById(id: number) {
  const rows = await db
    .select()
    .from(tables.users)
    .where(eq(tables.users.id, id))
    .limit(1)

  return rows[0]
}

export async function countAdmins(): Promise<number> {
  const rows = await db
    .select({ count: sql<number>`count(*)` })
    .from(tables.users)
    .where(eq(tables.users.role, 'admin'))

  return Number(rows[0]?.count ?? 0)
}

/** 后台展示用：去掉 password_hash 等无关字段 */
export function toAdminUser(row: Record<string, any>) {
  return {
    dbId: row.id,
    id: `${row.provider}:${row.externalId ?? ''}`,
    username: row.username,
    provider: row.provider,
    name: row.name ?? null,
    email: row.email ?? null,
    avatar: row.avatar ?? null,
    role: (row.role ?? 'user') as UserRole,
    locale: row.locale ?? null,
    timezone: row.timezone ?? null,
    phone: row.phone ?? null,
    phoneVerified: Boolean(row.phoneVerified),
    bootstrapAdmin: isBootstrapAdmin(row.email),
  }
}

