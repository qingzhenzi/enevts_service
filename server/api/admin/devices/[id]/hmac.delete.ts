import { eq } from 'drizzle-orm'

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

  const updatedAt = new Date()
  await db
    .update(tables.devices)
    .set({ authMode: 'token', hmacSecretEnc: null, updatedAt })
    .where(eq(tables.devices.id, id))

  log.info('admin.device.hmac_disabled', { by: admin.dbId, deviceId: id })

  return {
    device: toAdminDevice({ ...device, authMode: 'token', hmacSecretEnc: null, updatedAt }),
  }
})
