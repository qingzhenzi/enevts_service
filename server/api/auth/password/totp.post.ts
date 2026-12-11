import { eq } from 'drizzle-orm'
import { decryptSecret } from '~~/server/utils/crypto'
import { consumeRecoveryCode, verifyTotp } from '~~/server/utils/totp'
import {
  clearPendingLogin,
  completeLogin,
  findAuthUserById,
  readPendingLogin,
} from '~~/server/utils/auth-local'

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
  enforceRateLimit(event, {
    key: `auth:totp:ip:${event.context.clientIp ?? 'unknown'}`,
    capacity: 20,
    refillPerSec: 20 / 60,
  })

  const userId = readPendingLogin(event)
  if (!userId) {
    throw createError({ statusCode: 401, message: '登录已过期，请重新输入密码' })
  }

  const body = await readObjectBody(event)
  const code = String(body.code ?? '').trim()
  if (!code) throw createError({ statusCode: 400, message: '请输入动态码' })

  const row = await findAuthUserById(userId)
  if (!row || row.status !== 'active' || !row.totpEnabled || !row.totpSecretEnc) {
    clearPendingLogin(event)
    throw createError({ statusCode: 401, message: '登录状态无效' })
  }

  let secret: string
  try {
    secret = decryptSecret(row.totpSecretEnc, 'totp')
  } catch {
    throw createError({ statusCode: 500, message: '动态码密钥无法解密，请联系管理员' })
  }

  const step = verifyTotp(secret, code, { lastStep: Number(row.totpLastStep ?? 0) })
  if (step !== null) {
    await db.update(tables.users).set({ totpLastStep: step }).where(eq(tables.users.id, row.id))
    const user = await completeLogin(event, row)
    return { ok: true, user }
  }

  const remaining = consumeRecoveryCode(code, parseRecoveryCodes(row.recoveryCodes))
  if (remaining) {
    await db
      .update(tables.users)
      .set({ recoveryCodes: JSON.stringify(remaining) })
      .where(eq(tables.users.id, row.id))
    const user = await completeLogin(event, row)
    return { ok: true, user, usedRecoveryCode: true, remainingRecoveryCodes: remaining.length }
  }

  throw createError({ statusCode: 401, message: '动态码不正确' })
})
