import { and, eq } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const deviceId = requireIntParam(event, 'id')
  const tokenId = requireIntParam(event, 'tokenId')

  const rows = await db
    .select()
    .from(tables.deviceTokens)
    .where(and(
      eq(tables.deviceTokens.id, tokenId),
      eq(tables.deviceTokens.deviceId, deviceId),
    ))
    .limit(1)

  const token = rows[0]
  if (!token) {
    throw createError({ statusCode: 404, message: '令牌不存在' })
  }

  if (token.revokedAt) {
    return { token: toAdminDeviceToken(token) }
  }

  const revokedAt = new Date()
  await db
    .update(tables.deviceTokens)
    .set({ revokedAt })
    .where(eq(tables.deviceTokens.id, tokenId))

  log.info('admin.device.token_revoked', {
    by: admin.dbId,
    deviceId,
    tokenId,
  })

  await recordDeviceActivity(deviceId, 'token_revoked', admin.dbId, {
    tokenId,
    tokenPrefix: token.tokenPrefix,
  })

  return { token: toAdminDeviceToken({ ...token, revokedAt }) }
})
