import { eq } from 'drizzle-orm'
import { hashLocalPassword, passwordIssue, verifyLocalPassword } from '~~/server/utils/password'
import { findAuthUserById } from '~~/server/utils/auth-local'

export default defineEventHandler(async (event) => {
  const { user } = await requireUserSession(event)
  const body = await readObjectBody(event)
  const currentPassword = String(body.currentPassword ?? '')
  const newPassword = String(body.newPassword ?? '')

  // 改密是敏感操作：同一用户 5 次/10 分钟，正常操作完全够用。
  enforceRateLimit(event, {
    key: `auth:pwd:change:${user.dbId}`,
    capacity: 5,
    refillPerSec: 5 / 600,
  })

  const issue = passwordIssue(newPassword)
  if (issue) throw createError({ statusCode: 400, message: issue })

  const row = await findAuthUserById(Number(user.dbId))
  if (!row) throw createError({ statusCode: 404, message: '用户不存在' })

  // 已有密码的用户必须验证旧密码；OAuth 用户首次设置密码可以不带旧密码。
  if (row.passwordHash && !verifyLocalPassword(currentPassword, row.passwordHash)) {
    throw createError({ statusCode: 403, message: '当前密码不正确' })
  }

  await db
    .update(tables.users)
    .set({ passwordHash: hashLocalPassword(newPassword), passwordChangedAt: new Date() })
    .where(eq(tables.users.id, row.id))

  return { ok: true }
})
