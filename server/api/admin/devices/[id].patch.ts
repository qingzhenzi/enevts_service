import { eq } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const id = requireIntParam(event, 'id')
  const body = await readObjectBody(event)

  const existing = await db
    .select()
    .from(tables.devices)
    .where(eq(tables.devices.id, id))
    .limit(1)

  const device = existing[0]
  if (!device) {
    throw createError({ statusCode: 404, message: '设备不存在' })
  }

  const updates: Record<string, unknown> = {}

  if ('name' in body) {
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name || name.length > 64) {
      throw createError({ statusCode: 400, message: 'name 不能为空，且不超过 64 个字符' })
    }
    updates.name = name
  }

  if ('status' in body) {
    if (body.status !== 'active' && body.status !== 'disabled') {
      throw createError({ statusCode: 400, message: 'status 只能是 active 或 disabled' })
    }
    updates.status = body.status
  }

  if ('heartbeatIntervalSec' in body) {
    const interval = Number(body.heartbeatIntervalSec)
    if (!Number.isInteger(interval) || interval < 5 || interval > 86_400) {
      throw createError({ statusCode: 400, message: 'heartbeatIntervalSec 需为 5-86400 的整数' })
    }
    updates.heartbeatIntervalSec = interval
  }

  for (const field of ['model', 'location', 'firmware'] as const) {
    if (field in body) updates[field] = parseOptionalText(body[field], field)
  }

  if ('meta' in body) updates.meta = parseJsonObject(body.meta, 'meta')

  if (Object.keys(updates).length === 0) {
    throw createError({ statusCode: 400, message: '没有可更新的字段' })
  }

  updates.updatedAt = new Date()
  await db.update(tables.devices).set(updates).where(eq(tables.devices.id, id))

  if (updates.status && updates.status !== device.status) {
    log.info('admin.device.status_changed', {
      by: admin.dbId,
      deviceId: id,
      from: device.status,
      to: updates.status,
    })

    if (updates.status === 'disabled') {
      await closeOpenDeviceSessions(id, 'disabled')
    }

    await recordDeviceActivity(
      id,
      updates.status === 'disabled' ? 'disabled' : 'enabled',
      admin.dbId,
      { from: device.status, to: updates.status },
    )
  } else {
    await recordDeviceActivity(id, 'updated', admin.dbId, {
      fields: Object.keys(updates).filter(field => field !== 'updatedAt'),
    })
  }

  const rows = await db
    .select()
    .from(tables.devices)
    .where(eq(tables.devices.id, id))
    .limit(1)

  return { device: toAdminDevice(rows[0]) }
})
