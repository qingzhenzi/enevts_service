import { hashLocalPassword, verifyLocalPassword } from '~~/server/utils/password'
import { verifyCaptcha } from '~~/server/utils/captcha'
import { lockRemainingSec, needsCaptcha } from '~~/server/utils/login-policy'
import {
  clearLoginFailures,
  ipFailureCount,
  lockedUntilOf,
  recordIpFailure,
  registerLoginFailure,
  resetIpFailures,
} from '~~/server/utils/login-guard'
import { completeLogin, findPasswordUser, setPendingLogin } from '~~/server/utils/auth-local'

// 用户不存在时也跑一次 scrypt，避免用响应时间枚举账号。
let dummyHash: string | null = null

function tooMany(event: any, retryAfterSec: number, code = 'account_locked') {
  setResponseHeader(event, 'retry-after', retryAfterSec)
  return createError({
    statusCode: 429,
    message: `尝试过多，请 ${retryAfterSec} 秒后再试`,
    data: { code, retryAfterSec },
  })
}

export default defineEventHandler(async (event) => {
  const ip = String(event.context.clientIp ?? 'unknown')
  const body = await readObjectBody(event)
  const login = String(body.email ?? body.login ?? '').trim().toLowerCase()
  const password = String(body.password ?? '')
  const captchaId = String(body.captchaId ?? '')
  const captchaAnswer = String(body.captchaAnswer ?? '')

  enforceRateLimit(event, {
    key: `auth:login:ip:${ip}`,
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
  event.context.audit = {
    targetType: 'user',
    targetId: row?.id ?? null,
    meta: { login },
  }

  // 1) 账号是否在锁定中（跨 IP 累计，落库）。
  const lockedUntil = lockedUntilOf(row)
  const lockedFor = lockRemainingSec(lockedUntil)
  if (lockedFor > 0) throw tooMany(event, lockedFor)

  // 2) 失败过多后先过图形验证码，再校验密码。
  if (needsCaptcha(Number(row?.failedLoginCount ?? 0), ipFailureCount(ip))) {
    if (!captchaId || !captchaAnswer) {
      throw createError({
        statusCode: 428,
        message: '需要图形验证码',
        data: { code: 'captcha_required' },
      })
    }
    if (!verifyCaptcha(captchaId, captchaAnswer)) {
      recordIpFailure(ip)
      throw createError({
        statusCode: 400,
        message: '图形验证码不正确',
        data: { code: 'captcha_invalid' },
      })
    }
  }

  dummyHash ??= hashLocalPassword('dummy-password-000')
  const passwordOk = verifyLocalPassword(password, row?.passwordHash ?? dummyHash)

  if (!row || !row.passwordHash || !passwordOk) {
    recordIpFailure(ip)

    if (row) {
      const result = await registerLoginFailure(row)
      if (result.retryAfterSec > 0) throw tooMany(event, result.retryAfterSec)
    }

    throw createError({
      statusCode: 401,
      message: '邮箱或密码错误',
      data: { code: 'bad_credentials' },
    })
  }

  if (row.status !== 'active') {
    throw createError({ statusCode: 403, message: '账号已停用，请联系管理员' })
  }

  if (row.totpEnabled) {
    setPendingLogin(event, row.id)
    // 第一步只是密码校验通过、还没完成登录：不记「登录成功」审计，留到动态码那一步，
    // 否则运行分析里的登录成功次数会虚高一倍。
    event.context.audit = { ...(event.context.audit ?? {}), skip: true }
    return { totpRequired: true }
  }

  await clearLoginFailures(row)
  resetIpFailures(ip)

  const user = await completeLogin(event, row)
  return { ok: true, user }
})
