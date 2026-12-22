export default defineEventHandler(async (event) => {
  const device = await requireDevice(event)
  const body = await readObjectBody(event)

  const code = typeof body.code === 'string' ? body.code.trim() : ''
  if (!code || code.length > 32) {
    throw createError({ statusCode: 400, message: 'code 必填，且不超过 32 个字符' })
  }

  // 防止拿设备合法凭据暴力猜登记码
  enforceRateLimit(event, {
    key: `face-enroll:${device.id}`,
    capacity: getFaceRateLimitPerMin('enroll'),
    refillPerSec: getFaceRateLimitPerMin('enroll') / 60,
  })

  const { personId, ...challenge } = await issueFaceEnrollTicket({
    device,
    code,
    sourceIp: event.context.clientIp || null,
  })

  event.context.audit = {
    targetId: personId,
    meta: { devicePublicId: device.publicId, challengeId: challenge.challengeId },
  }

  log.info('device.face.enroll_ticket_issued', {
    device: device.publicId,
    personId,
    challengeId: challenge.challengeId,
  })

  return { ok: true, ...challenge }
})
