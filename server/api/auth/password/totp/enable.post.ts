import { eq } from 'drizzle-orm'
import { decryptSecret } from '~~/server/utils/crypto'
import { generateRecoveryCodes, verifyTotp } from '~~/server/utils/totp'
import { findAuthUserById } from '~~/server/utils/auth-local'

export default defineEventHandler(async (event) => {
  const { user } = await requireUserSession(event)
  const body = await readObjectBody(event)
  const code = String(body.code ?? '').trim()

  enforceRateLimit(event, {
    key: `auth:totp:enable:${user.dbId}`,
    capacity: 10,
    refillPerSec: 10 / 300,
  })

  const row = await findAuthUserById(Number(user.dbId))
  if (!row || !row.totpSecretEnc) {
    throw createError({ statusCode: 409, message: '请先生成动态码密钥' })
  }

  const secret = decryptSecret(row.totpSecretEnc, 'totp')
  const step = verifyTotp(secret, code)
  if (step === null) {
    throw createError({ statusCode: 400, message: '动态码不正确，请核对设备时间后重试' })
  }

  const { codes, hashes } = generateRecoveryCodes()
  await db
    .update(tables.users)
    .set({
      totpEnabled: true,
      totpLastStep: step,
      recoveryCodes: JSON.stringify(hashes),
    })
    .where(eq(tables.users.id, row.id))

  // 恢复码只在这里返回一次，之后只存哈希。
  return { ok: true, recoveryCodes: codes }
})
