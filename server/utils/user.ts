import type { H3Event } from 'h3'
import { and, eq, sql } from 'drizzle-orm'
import { I18N_LOCALE_COOKIE, LOCALE_COOKIE_MAX_AGE } from '../../shared/i18n'

export type OAuthUserProfile =
  Pick<AppUser, 'provider' | 'name' | 'email'>
  & Partial<Pick<AppUser, 'avatar' | 'locale' | 'timezone' | 'phone'>>
  & { externalId: string }

export type UserProfilePatch =
  Partial<Pick<AppUser, 'username' | 'name' | 'locale' | 'timezone' | 'phone'>>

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

/**
 * 超级管理员由环境变量指定，也可由运维在数据库里直接写入 role='superadmin'。
 * 一旦是超管，系统内（API/UI）不允许修改其角色或封禁。
 */
export function isSuperAdminEmail(email?: string | null) {
  if (!email) return false
  const allowed = (process.env.SUPER_ADMIN_EMAILS ?? '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
  return allowed.includes(email.toLowerCase())
}

export function effectiveRole(row: { email?: string | null, role?: string | null }): UserRole {
  if (isSuperAdminEmail(row.email)) return 'superadmin'
  if (row.role === 'superadmin') return 'superadmin'
  if (row.role === 'admin') return 'admin'
  return 'user'
}

export function isAdminRole(role?: string | null) {
  return role === 'admin' || role === 'superadmin'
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
    role: effectiveRole(row),
    status: (row.status ?? 'active') as UserStatus,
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
  // 第一个落库的用户（例如未走 /setup 直接走微软登录）直接成为超级管理员。
  const counted = await db.select({ count: sql<number>`count(*)` }).from(tables.users)
  const isFirstUser = Number(counted[0]?.count ?? 0) === 0
  const values = {
    username: `${profile.provider}:${profile.externalId}`,
    provider: profile.provider,
    externalId: profile.externalId,
    name: profile.name,
    email: profile.email,
    avatar: profile.avatar ?? null,
    role: isFirstUser
      ? 'superadmin' as const
      : isBootstrapAdmin(profile.email) ? 'admin' as const : 'user' as const,
    status: 'active' as const,
    createdAt: new Date(),
    lastLoginAt: new Date(),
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
    // 显示名字可在账号安全页修改，重新登录时不能覆盖用户的自定义值
    name: existing.name || profile.name,
    email: profile.email || existing.email,
    lastLoginAt: new Date(),
  }
  if (profile.avatar) updates.avatar = profile.avatar
  // 环境变量里配置的管理员每次登录都会被纠正回来
  if (isBootstrapAdmin(profile.email) && existing.role !== 'admin' && existing.role !== 'superadmin') {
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
  if (patch.name !== undefined) updates.name = patch.name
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
        name: patch.name ?? user.name,
        email: user.email,
        avatar: user.avatar ?? null,
        role: user.role === 'admin' ? 'admin' : 'user',
        status: 'active',
        createdAt: new Date(),
        lastLoginAt: new Date(),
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
    .select({
      email: tables.users.email,
      role: tables.users.role,
      status: tables.users.status,
    })
    .from(tables.users)

  return rows.filter(row => row.status === 'active' && isAdminRole(effectiveRole(row))).length
}

/** 后台展示用：去掉 password_hash 等无关字段 */
export function toAdminUser(row: Record<string, any>) {
  const role = effectiveRole(row)

  return {
    dbId: row.id,
    id: `${row.provider}:${row.externalId ?? ''}`,
    username: row.username,
    provider: row.provider,
    hasPassword: Boolean(row.passwordHash),
    name: row.name ?? null,
    email: row.email ?? null,
    avatar: row.avatar ?? null,
    role,
    superadmin: role === 'superadmin',
    status: (row.status ?? 'active') as UserStatus,
    bootstrapAdmin: isBootstrapAdmin(row.email),
    locale: row.locale ?? null,
    timezone: row.timezone ?? null,
    phone: row.phone ?? null,
    phoneVerified: Boolean(row.phoneVerified),
    createdAt: toIso(row.createdAt),
    lastLoginAt: toIso(row.lastLoginAt),
  }
}
