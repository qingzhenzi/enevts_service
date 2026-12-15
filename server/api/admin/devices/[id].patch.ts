import { eq } from 'drizzle-orm'
import type { DeviceKind } from '~~/shared/automation'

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

  // ---- 设备模型扩展（设计 §4.1） ----
  if ('kind' in body) updates.kind = parseDeviceKind(body.kind, device.kind ?? 'terminal')
  if ('transport' in body) updates.transport = parseDeviceTransport(body.transport, device.transport ?? 'http')

  if ('siteId' in body) {
    const siteId = parseOptionalId(body.siteId, 'siteId')
    await assertDeviceSiteExists(siteId)
    updates.siteId = siteId
  }

  if ('parentId' in body) {
    const parentId = parseOptionalId(body.parentId, 'parentId')
    await assertDeviceParentValid(parentId, id)
    updates.parentId = parentId
  }

  const effectiveKind = (updates.kind as DeviceKind | undefined) ?? (device.kind ?? 'terminal')
  if ('capabilities' in body) {
    updates.capabilities = normalizeDeviceCapabilities(body.capabilities, effectiveKind)
      ?? defaultCapabilitiesFor(effectiveKind)
  } else if (updates.kind !== undefined && updates.kind !== device.kind) {
    // 改 kind 且没显式给 capabilities：重置为新 kind 默认能力，避免 door 设备留下 lamp.* 能力
    updates.capabilities = defaultCapabilitiesFor(effectiveKind)
  }

  if (Object.keys(updates).length === 0) {
    throw createError({ statusCode: 400, message: '没有可更新的字段' })
  }

  updates.updatedAt = new Date()
  await db.update(tables.devices).set(updates).where(eq(tables.devices.id, id))

  const changedFields = Object.keys(updates).filter(field => field !== 'updatedAt')
  const statusChanged = updates.status !== undefined && updates.status !== device.status
  const kindChanged = updates.kind !== undefined && updates.kind !== device.kind

  if (statusChanged) {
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
      {
        from: device.status,
        to: updates.status,
        fields: changedFields.filter(field => field !== 'status'),
      },
    )
  }

  if (kindChanged) {
    log.info('admin.device.kind_changed', {
      by: admin.dbId,
      deviceId: id,
      from: device.kind,
      to: updates.kind,
      fields: changedFields,
    })

    await recordDeviceActivity(id, 'kind_changed', admin.dbId, {
      from: device.kind,
      to: updates.kind,
      capabilities: updates.capabilities ?? device.capabilities ?? null,
      fields: changedFields,
    })
  } else if (!statusChanged) {
    await recordDeviceActivity(id, 'updated', admin.dbId, { fields: changedFields })
  }

  const rows = await db
    .select()
    .from(tables.devices)
    .where(eq(tables.devices.id, id))
    .limit(1)

  event.context.audit = {
    meta: {
      fields: changedFields,
      ...(statusChanged ? { status: { from: device.status, to: updates.status } } : {}),
      ...(kindChanged ? { kind: { from: device.kind, to: updates.kind } } : {}),
    },
  }

  return { device: toAdminDevice(rows[0]) }
})
