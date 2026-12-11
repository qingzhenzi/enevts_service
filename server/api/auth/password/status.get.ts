import { findAuthUserById } from '~~/server/utils/auth-local'

function countCodes(raw: string | null): number {
  if (!raw) return 0
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.length : 0
  } catch {
    return 0
  }
}

export default defineEventHandler(async (event) => {
  const { user } = await requireUserSession(event)
  const row = await findAuthUserById(Number(user.dbId))
  if (!row) throw createError({ statusCode: 404, message: '用户不存在' })

  return {
    hasPassword: Boolean(row.passwordHash),
    passwordChangedAt: row.passwordChangedAt ?? null,
    totpEnabled: Boolean(row.totpEnabled),
    recoveryCodesLeft: countCodes(row.recoveryCodes),
  }
})
