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

  const secret = generateHmacSecret()
  const hmacSecretEnc = encryptDeviceSecret(secret)
  const updatedAt = new Date()

  await db
    .update(tables.devices)
    .set({ authMode: 'hmac', hmacSecretEnc, updatedAt })
    .where(eq(tables.devices.id, id))

  log.info('admin.device.hmac_enabled', { by: admin.dbId, deviceId: id })

  return {
    device: toAdminDevice({ ...device, authMode: 'hmac', hmacSecretEnc, updatedAt }),
    secret,
    warning: '签名密钥只返回这一次；启用后该设备的请求必须携带 X-Timestamp / X-Nonce / X-Signature',
  }
})
