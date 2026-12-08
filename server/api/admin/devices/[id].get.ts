import { and, desc, eq, isNull } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  await requireAdmin(event)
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

  const openSessions = await db
    .select({ id: tables.deviceSessions.id })
    .from(tables.deviceSessions)
    .where(and(
      eq(tables.deviceSessions.deviceId, id),
      isNull(tables.deviceSessions.endedAt),
    ))
    .limit(1)

  const tokens = await db
    .select()
    .from(tables.deviceTokens)
    .where(eq(tables.deviceTokens.deviceId, id))
    .orderBy(desc(tables.deviceTokens.createdAt))
    .limit(100)

  return {
    device: {
      ...toAdminDevice(device),
      online: device.status === 'active' && Boolean(openSessions[0]),
    },
    tokens: tokens.map(toAdminDeviceToken),
  }
})
