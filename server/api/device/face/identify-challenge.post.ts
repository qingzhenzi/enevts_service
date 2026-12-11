export default defineEventHandler(async (event) => {
  const device = await requireDevice(event)

  // 1:N 比 1:1 敏感，单设备单独限流
  enforceRateLimit(event, {
    key: `face-identify:${device.id}`,
    capacity: getFaceRateLimitPerMin('identify'),
    refillPerSec: getFaceRateLimitPerMin('identify') / 60,
  })

  const challenge = await issueFaceIdentifyTicket({
    device,
    sourceIp: event.context.clientIp || null,
  })

  log.info('device.face.identify_challenge_issued', {
    device: device.publicId,
    challengeId: challenge.challengeId,
    group: challenge.groupId,
  })

  return { ok: true, ...challenge }
})
