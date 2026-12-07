import { and, eq, isNull } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const deviceId = requireIntParam(event, 'id')
  const body = await readObjectBody(event)

  const devices = await db
    .select({ id: tables.devices.id })
    .from(tables.devices)
    .where(eq(tables.devices.id, deviceId))
    .limit(1)
  if (!devices[0]) {
    throw createError({ statusCode: 404, message: '设备不存在' })
  }

  const label = parseOptionalText(body.label, 'label', 64)

  let expiresInDays: number | null = null
  if (body.expiresInDays !== undefined && body.expiresInDays !== null) {
    const value = Number(body.expiresInDays)
    if (!Number.isInteger(value) || value < 1 || value > 3650) {
      throw createError({ statusCode: 400, message: 'expiresInDays 需为 1-3650 的整数' })
    }
    expiresInDays = value
  }

  const revokePrevious = body.revokePrevious === true
  if (revokePrevious) {
    await db
      .update(tables.deviceTokens)
      .set({ revokedAt: new Date() })
      .where(and(
        eq(tables.deviceTokens.deviceId, deviceId),
        isNull(tables.deviceTokens.revokedAt),
      ))
  }

  const { token, row } = await issueDeviceToken(deviceId, { label, expiresInDays })

  log.info('admin.device.token_issued', {
    by: admin.dbId,
    deviceId,
    tokenId: row.id,
    revokedPrevious: revokePrevious,
  })

  return {
    token: { ...toAdminDeviceToken(row), value: token },
    warning: '设备令牌只返回这一次，请立即保存到设备',
  }
})
