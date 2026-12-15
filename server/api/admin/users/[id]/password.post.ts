import { eq } from 'drizzle-orm'
import { hashLocalPassword, passwordIssue } from '~~/server/utils/password'
import { findAuthUserById } from '~~/server/utils/auth-local'

export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const id = requireIntParam(event, 'id')
  const body = await readObjectBody(event)
  const password = String(body.password ?? '')

  const issue = passwordIssue(password)
  if (issue) throw createError({ statusCode: 400, message: issue })

  const row = await findAuthUserById(id)
  if (!row) throw createError({ statusCode: 404, message: '用户不存在' })
  if (isSuperAdminEmail(row.email) && !isSuperAdminEmail(admin.email)) {
    throw createError({ statusCode: 403, message: '不能重置超级管理员的密码' })
  }

  await db
    .update(tables.users)
    .set({ passwordHash: hashLocalPassword(password), passwordChangedAt: new Date() })
    .where(eq(tables.users.id, id))

  event.context.audit = { meta: { email: row.email ?? null } }

  return { ok: true }
})
