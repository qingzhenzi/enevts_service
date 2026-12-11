import { eq } from 'drizzle-orm'
import { encryptSecret } from '~~/server/utils/crypto'
import { generateTotpSecret, otpauthUrl } from '~~/server/utils/totp'
import { findAuthUserById } from '~~/server/utils/auth-local'

export default defineEventHandler(async (event) => {
  const { user } = await requireUserSession(event)
  enforceRateLimit(event, {
    key: `auth:totp:init:${user.dbId}`,
    capacity: 5,
    refillPerSec: 5 / 300,
  })

  const row = await findAuthUserById(Number(user.dbId))
  if (!row) throw createError({ statusCode: 404, message: '用户不存在' })
  if (row.totpEnabled) {
    throw createError({ statusCode: 409, message: '动态码已开启，如需重置请先关闭' })
  }

  const secret = generateTotpSecret()
  await db
    .update(tables.users)
    .set({ totpSecretEnc: encryptSecret(secret, 'totp'), totpEnabled: false, totpLastStep: 0 })
    .where(eq(tables.users.id, row.id))

  return {
    secret,
    otpauthUrl: otpauthUrl({ secret, account: row.email || row.username }),
  }
})
