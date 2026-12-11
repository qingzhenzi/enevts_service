import { hashLocalPassword, verifyLocalPassword } from '~~/server/utils/password'
import {
  completeLogin,
  findPasswordUser,
  setPendingLogin,
} from '~~/server/utils/auth-local'

// 用户不存在时也跑一次 scrypt，避免用响应时间枚举账号。
let dummyHash: string | null = null

export default defineEventHandler(async (event) => {
  const body = await readObjectBody(event)
  const login = String(body.email ?? body.login ?? '').trim().toLowerCase()
  const password = String(body.password ?? '')

  enforceRateLimit(event, {
    key: `auth:login:ip:${event.context.clientIp ?? 'unknown'}`,
    capacity: 20,
    refillPerSec: 20 / 60,
  })

  if (!login || !password) {
    throw createError({ statusCode: 400, message: '请输入邮箱和密码' })
  }

  enforceRateLimit(event, {
    key: `auth:login:acct:${login}`,
    capacity: 8,
    refillPerSec: 8 / 300,
  })

  const row = await findPasswordUser(login)
  dummyHash ??= hashLocalPassword('dummy-password-000')

  const passwordOk = verifyLocalPassword(password, row?.passwordHash ?? dummyHash)
  if (!row || !row.passwordHash || !passwordOk) {
    throw createError({ statusCode: 401, message: '邮箱或密码错误' })
  }
  if (row.status !== 'active') {
    throw createError({ statusCode: 403, message: '账号已停用，请联系管理员' })
  }

  if (row.totpEnabled) {
    setPendingLogin(event, row.id)
    return { totpRequired: true }
  }

  const user = await completeLogin(event, row)
  return { ok: true, user }
})
