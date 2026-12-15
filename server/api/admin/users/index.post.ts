import { or, sql } from 'drizzle-orm'
import { hashLocalPassword, passwordIssue } from '~~/server/utils/password'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const USERNAME_RE = /^[^\s]{2,64}$/

/**
 * 管理员创建本地账号。
 * 只创建 user/admin 两种角色；超级管理员由 ADMIN_EMAILS 环境变量控制，不能通过接口产生。
 */
export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const body = await readObjectBody(event)

  const username = String(body.username ?? '').trim()
  if (!USERNAME_RE.test(username)) {
    throw createError({
      statusCode: 400,
      message: '用户名需为 2-64 个字符，且不能包含空白（可用邮箱作为用户名）',
    })
  }

  const emailInput = String(body.email ?? '').trim().toLowerCase()
  const email = emailInput || (EMAIL_RE.test(username.toLowerCase()) ? username.toLowerCase() : '')
  if (email && !EMAIL_RE.test(email)) {
    throw createError({ statusCode: 400, message: '邮箱格式不正确' })
  }

  const name = String(body.name ?? '').trim() || username
  const password = String(body.password ?? '')
  const passwordError = passwordIssue(password)
  if (passwordError) {
    throw createError({ statusCode: 400, message: passwordError })
  }

  const role = body.role === undefined ? 'user' : body.role
  if (role !== 'user' && role !== 'admin') {
    throw createError({ statusCode: 400, message: 'role 只能是 user 或 admin' })
  }

  const usernameLower = username.toLowerCase()
  const conflicts = await db
    .select({ id: tables.users.id })
    .from(tables.users)
    .where(
      email
        ? or(
            sql`lower(${tables.users.username}) = ${usernameLower}`,
            sql`lower(coalesce(${tables.users.email}, '')) = ${email}`,
          )
        : sql`lower(${tables.users.username}) = ${usernameLower}`,
    )
    .limit(1)
  if (conflicts.length) {
    throw createError({ statusCode: 409, message: '用户名或邮箱已被使用' })
  }

  let row: Record<string, any> | undefined
  try {
    const inserted = await db
      .insert(tables.users)
      .values({
        username,
        provider: 'local',
        externalId: username,
        name,
        email: email || null,
        role,
        status: 'active',
        passwordHash: hashLocalPassword(password),
        passwordChangedAt: new Date(),
        createdAt: new Date(),
      })
      .returning()
    row = inserted[0]
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw createError({ statusCode: 409, message: '用户名已存在' })
    }
    throw err
  }

  if (!row) {
    throw createError({ statusCode: 503, message: '创建用户失败，请重试' })
  }

  log.info('admin.user.created', {
    by: admin.dbId,
    target: row.id,
    role,
  })

  event.context.audit = {
    targetType: 'user',
    targetId: row.id,
    meta: { username, email: email || null, role },
  }

  return { user: toAdminUser(row) }
})
