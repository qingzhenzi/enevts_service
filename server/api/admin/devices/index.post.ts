import { eq } from 'drizzle-orm'

const PUBLIC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{1,63}$/

export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const body = await readObjectBody(event)

  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name || name.length > 64) {
    throw createError({ statusCode: 400, message: 'name 必填，且不超过 64 个字符' })
  }

  let publicId = newDevicePublicId()
  if (body.publicId !== undefined && body.publicId !== null && body.publicId !== '') {
    if (typeof body.publicId !== 'string' || !PUBLIC_ID_RE.test(body.publicId.trim())) {
      throw createError({ statusCode: 400, message: 'publicId 只能是 2-64 位字母、数字、下划线、点、冒号或短横线' })
    }
    publicId = body.publicId.trim()
  }

  let heartbeatIntervalSec: number
  if (body.heartbeatIntervalSec === undefined || body.heartbeatIntervalSec === null || body.heartbeatIntervalSec === '') {
    heartbeatIntervalSec = (await getAppSettings()).heartbeatIntervalSecDefault
  } else {
    heartbeatIntervalSec = Number(body.heartbeatIntervalSec)
  }
  if (!Number.isInteger(heartbeatIntervalSec) || heartbeatIntervalSec < 5 || heartbeatIntervalSec > 86_400) {
    throw createError({ statusCode: 400, message: 'heartbeatIntervalSec 需为 5-86400 的整数' })
  }

  const existing = await db
    .select({ id: tables.devices.id })
    .from(tables.devices)
    .where(eq(tables.devices.publicId, publicId))
    .limit(1)
  if (existing[0]) {
    throw createError({ statusCode: 409, message: `publicId 已存在: ${publicId}` })
  }

  // 设备模型扩展（设计 §4.1）：老客户端不传时保持 terminal/http，行为不变
  const kind = parseDeviceKind(body.kind)
  const transport = parseDeviceTransport(body.transport)
  const siteId = 'siteId' in body ? parseOptionalId(body.siteId, 'siteId') : null
  const parentId = 'parentId' in body ? parseOptionalId(body.parentId, 'parentId') : null
  await assertDeviceSiteExists(siteId)
  await assertDeviceParentValid(parentId)
  const capabilities = normalizeDeviceCapabilities(body.capabilities, kind) ?? defaultCapabilitiesFor(kind)

  const secret = generateHmacSecret()
  const hmacSecretEnc = encryptDeviceSecret(secret)

  const now = new Date()
  const rows = await db.insert(tables.devices).values({
    publicId,
    name,
    model: parseOptionalText(body.model, 'model', 64),
    location: parseOptionalText(body.location, 'location', 128),
    firmware: parseOptionalText(body.firmware, 'firmware', 64),
    heartbeatIntervalSec,
    kind,
    transport,
    siteId,
    parentId,
    capabilities,
    hmacSecretEnc,
    meta: parseJsonObject(body.meta, 'meta'),
    createdAt: now,
    updatedAt: now,
  }).returning()

  const device = rows[0]
  const { token, row: tokenRow } = await issueDeviceToken(device.id, { label: '初始令牌' })

  log.info('admin.device.created', {
    by: admin.dbId,
    deviceId: device.id,
    publicId: device.publicId,
    kind,
    transport,
  })

  await recordDeviceActivity(device.id, 'created', admin.dbId, {
    publicId: device.publicId,
    name: device.name,
    kind,
    transport,
    siteId,
    parentId,
    capabilities,
  })

  event.context.audit = {
    targetType: 'device',
    targetId: device.id,
    meta: { publicId: device.publicId, name: device.name, kind, transport },
  }

  return {
    device: toAdminDevice(device),
    token: { ...toAdminDeviceToken(tokenRow), value: token },
    secret,
    warning: '设备令牌和签名密钥只返回这一次，请立即保存到设备',
  }
})
