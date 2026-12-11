import { eq } from 'drizzle-orm'
import { decryptSecret } from '~~/server/utils/crypto'
import { consumeRecoveryCode, verifyTotp } from '~~/server/utils/totp'
import { findAuthUserById } from '~~/server/utils/auth-local'
import { verifyLocalPassword } from '~~/server/utils/password'

function parseRecoveryCodes(raw: string | null): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

export default defineEventHandler(async (event) => {
  const { user } = await requireUserSession(event)
  const body = await readObjectBody(event)
  const code = String(body.code ?? '').trim()
  const password = String(body.password ?? '')

  enforceRateLimit(event, {
    key: `auth:totp:disable:${user.dbId}`,
    capacity: 10,
    refillPerSec: 10 / 300,
  })

  const row = await findAuthUserById(Number(user.dbId))
  if (!row || !row.totpEnabled) {
    throw createError({ statusCode: 409, message: '动态码未开启' })
  }

  let verified = false
  if (row.totpSecretEnc && code) {
    const secret = decryptSecret(row.totpSecretEnc, 'totp')
    verified = verifyTotp(secret, code, { lastStep: Number(row.totpLastStep ?? 0) }) !== null
  }
  if (!verified && code) {
    verified = consumeRecoveryCode(code, parseRecoveryCodes(row.recoveryCodes)) !== null
  }
  if (!verified && password) {
    verified = verifyLocalPassword(password, row.passwordHash)
  }

  if (!verified) {
    throw createError({ statusCode: 403, message: '需要动态码、恢复码或当前密码之一' })
  }

  await db
    .update(tables.users)
    .set({ totpEnabled: false, totpSecretEnc: null, totpLastStep: 0, recoveryCodes: null })
    .where(eq(tables.users.id, row.id))

  return { ok: true }
})
