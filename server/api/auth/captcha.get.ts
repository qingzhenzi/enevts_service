import { createCaptcha } from '~~/server/utils/captcha'

export default defineEventHandler((event) => {
  enforceRateLimit(event, {
    key: `auth:captcha:ip:${event.context.clientIp ?? 'unknown'}`,
    capacity: 30,
    refillPerSec: 30 / 60,
  })

  return createCaptcha()
})
