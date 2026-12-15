import { sql } from 'drizzle-orm'
import { hashLocalPassword, passwordIssue } from '~~/server/utils/password'
import { completeLogin } from '~~/server/utils/auth-local'

export default defineEventHandler(async (event) => {
  enforceRateLimit(event, {
    key: `auth:setup:ip:${event.context.clientIp ?? 'unknown'}`,
    capacity: 5,
    refillPerSec: 5 / 300,
  })

  const counted = await db.select({ count: sql<number>`count(*)` }).from(tables.users)
  if (Number(counted[0]?.count ?? 0) > 0) {
    throw createError({ statusCode: 403, message: '系统已完成初始化，不能再创建初始管理员' })
  }

  const setupToken = process.env.SETUP_TOKEN
  if (setupToken) {
    const provided = getHeader(event, 'x-setup-token')
    if (provided !== setupToken) {
      throw createError({ statusCode: 403, message: '初始化令牌不正确' })
    }
  }

  const body = await readObjectBody(event)
  const email = String(body.email ?? '').trim().toLowerCase()
  const name = String(body.name ?? '').trim() || email
  const password = String(body.password ?? '')

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw createError({ statusCode: 400, message: '邮箱格式不正确' })
  }
  const issue = passwordIssue(password)
  if (issue) throw createError({ statusCode: 400, message: issue })

  const inserted = await db
    .insert(tables.users)
    .values({
      username: email,
      provider: 'local',
      externalId: email,
      name,
      email,
      // 首个用户直接是超级管理员：系统内不能改角色/封禁，避免第一任管理员被误操作后无人可管。
      role: 'superadmin',
      status: 'active',
      passwordHash: hashLocalPassword(password),
      passwordChangedAt: new Date(),
      createdAt: new Date(),
      lastLoginAt: new Date(),
    })
    .returning()

  const row = inserted[0]
  if (!row) throw createError({ statusCode: 503, message: '创建管理员失败，请重试' })

  event.context.audit = {
    actorId: row.id,
    actorName: row.name ?? null,
    actorEmail: row.email ?? null,
    targetType: 'user',
    targetId: row.id,
    meta: { email, role: 'superadmin' },
  }

  const user = await completeLogin(event, row)
  return { ok: true, user }
})
