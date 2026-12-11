export default defineEventHandler(async (event) => {
  const device = await requireDevice(event)
  const body = await readObjectBody(event)

  const personUid = typeof body.personUid === 'string' ? body.personUid.trim() : ''
  if (!personUid || personUid.length > 64) {
    throw createError({ statusCode: 400, message: 'personUid 必填，且不超过 64 个字符' })
  }

  // 人脸验证是敏感操作，单设备单独限流，避免用合法凭据刷库
  enforceRateLimit(event, {
    key: `face-verify:${device.id}`,
    capacity: getFaceRateLimitPerMin('verify'),
    refillPerSec: getFaceRateLimitPerMin('verify') / 60,
  })

  const person = await findPersonByUid(personUid)
  if (!person) {
    throw createError({
      statusCode: 422,
      message: '人员不存在',
      data: { code: 'unknown_person', personUid },
    })
  }
  if (person.status !== 'active') {
    throw createError({
      statusCode: 422,
      message: '人员已停用或归档',
      data: { code: 'person_inactive', personUid },
    })
  }

  const challenge = await issueFaceVerifyTicket({
    person,
    device,
    sourceIp: event.context.clientIp || null,
  })

  log.info('device.face.challenge_issued', {
    device: device.publicId,
    personId: person.id,
    challengeId: challenge.challengeId,
  })

  return { ok: true, ...challenge }
})
