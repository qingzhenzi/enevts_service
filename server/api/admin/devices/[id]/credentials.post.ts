import { and, eq, isNull } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const id = requireIntParam(event, 'id')

  const rows = await db
    .select()
    .from(tables.devices)
    .where(eq(tables.devices.id, id))
    .limit(1)

  const device = rows[0]
  if (!device) {
    throw createError({ statusCode: 404, message: '设备不存在' })
  }

  const now = new Date()

  // 轮换即吊销：旧令牌立即失效，避免新旧凭据同时可用
  await db
    .update(tables.deviceTokens)
    .set({ revokedAt: now })
    .where(and(
      eq(tables.deviceTokens.deviceId, id),
      isNull(tables.deviceTokens.revokedAt),
    ))

  const { token, row: tokenRow } = await issueDeviceToken(id, { label: '凭据重置' })

  const secret = generateHmacSecret()
  const hmacSecretEnc = encryptDeviceSecret(secret)
  const updatedAt = new Date()

  const updatedRows = await db
    .update(tables.devices)
    .set({ hmacSecretEnc, updatedAt })
    .where(eq(tables.devices.id, id))
    .returning()

  await closeOpenDeviceSessions(id, 'credentials_rotated')

  log.info('admin.device.credentials_rotated', {
    by: admin.dbId,
    deviceId: id,
    tokenId: tokenRow.id,
  })

  await recordDeviceActivity(id, 'credentials_rotated', admin.dbId, {
    tokenId: tokenRow.id,
  })

  return {
    device: toAdminDevice(updatedRows[0]),
    token: { ...toAdminDeviceToken(tokenRow), value: token },
    secret,
    warning: '新凭据只返回这一次，请立即更新设备',
  }
})
