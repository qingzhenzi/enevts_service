import { desc, eq } from 'drizzle-orm'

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

  const tokens = await db
    .select()
    .from(tables.deviceTokens)
    .where(eq(tables.deviceTokens.deviceId, id))
    .orderBy(desc(tables.deviceTokens.createdAt))
    .limit(100)

  return {
    device: toAdminDevice(device),
    tokens: tokens.map(toAdminDeviceToken),
  }
})
