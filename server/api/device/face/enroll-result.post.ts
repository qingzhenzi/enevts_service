export default defineEventHandler(async (event) => {
  const device = await requireDevice(event)
  const body = await readObjectBody(event)

  const receipt = typeof body.receipt === 'string' ? body.receipt.trim() : ''
  if (!receipt || receipt.length > 8_192) {
    throw createError({ statusCode: 400, message: 'receipt 必填，且不超过 8192 个字符' })
  }

  const result = await consumeFaceReceipt({ device, receipt, expectedPurpose: 'enroll' })

  const auditPersonId = (result as any).personId ?? (result as any).person?.id ?? null
  event.context.audit = {
    targetId: auditPersonId,
    meta: {
      devicePublicId: device.publicId,
      subjectId: (result as any).subjectId ?? (result as any).person?.subjectId ?? null,
      enrolled: result.enrolled === true,
      decision: result.decision ?? null,
    },
  }

  log.info('device.face.enroll_result', {
    device: device.publicId,
    enrolled: result.enrolled === true,
    decision: result.decision,
  })

  return result
})
