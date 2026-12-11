export default defineEventHandler(async (event) => {
  const device = await requireDevice(event)
  const body = await readObjectBody(event)

  const receipt = typeof body.receipt === 'string' ? body.receipt.trim() : ''
  if (!receipt || receipt.length > 8_192) {
    throw createError({ statusCode: 400, message: 'receipt 必填，且不超过 8192 个字符' })
  }

  const result = await consumeFaceReceipt({ device, receipt, expectedPurpose: 'enroll' })

  log.info('device.face.enroll_result', {
    device: device.publicId,
    enrolled: result.enrolled === true,
    decision: result.decision,
  })

  return result
})
