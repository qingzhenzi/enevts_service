export default defineEventHandler(async (event) => {
  const device = await requireDevice(event)
  const body = await readObjectBody(event)

  const personUid = typeof body.personUid === 'string' ? body.personUid.trim() : ''
  if (!personUid || personUid.length > 64) {
    throw createError({ statusCode: 400, message: 'personUid 必填，且不超过 64 个字符' })
  }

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

  const challenge = await issueFaceEnrollTicket({
    person,
    device,
    code,
    sourceIp: event.context.clientIp || null,
  })

  log.info('device.face.enroll_ticket_issued', {
    device: device.publicId,
    personId: person.id,
    challengeId: challenge.challengeId,
  })

  return { ok: true, ...challenge }
})
