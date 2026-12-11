import { createHash, randomBytes } from 'node:crypto'
import type { H3Event } from 'h3'
import { and, eq, gt, isNull, lt, or } from 'drizzle-orm'
import type { DeviceKind, DeviceTransport } from '../../shared/automation'
import { DEVICE_CAPABILITIES_BY_KIND } from './automation/capabilities'

const TOKEN_PREFIX = 'evt_'
const TOKEN_BYTES = 32
const TOUCH_INTERVAL_MS = 30_000
const ONLINE_FACTOR = 2.5
const AUTH_FAILURE_LIMIT_PER_MIN = Number(process.env.DEVICE_AUTH_FAILURE_LIMIT_PER_MIN) || 30
const DEVICE_LIMIT_PER_MIN = Number(process.env.DEVICE_RATE_LIMIT_PER_MIN) || 120
// 事件 meta 允许 128 KB，请求体整体留到 256 KB
const MAX_BODY_BYTES = 256 * 1024

/** 库中只存哈希：拖库拿不到可直接使用的设备凭据 */
export function hashDeviceToken(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

export function generateDeviceToken() {
  const token = `${TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString('base64url')}`
  return { token, tokenHash: hashDeviceToken(token), tokenPrefix: token.slice(0, 12) }
}

export function newDevicePublicId() {
  return `dev_${randomBytes(5).toString('hex')}`
}

/**
 * 设备凭据只从请求头取，绝不接受 query string（会进访问日志）。
 * X-Device-Token 是给不方便改 Authorization 的固件准备的后备。
 */
function deviceTokenFromRequest(event: H3Event) {
  const authorization = getHeader(event, 'authorization')
  const bearer = authorization && /^Bearer\s+(.+)$/i.exec(authorization.trim())
  if (bearer) return bearer[1].trim()

  return getHeader(event, 'x-device-token')?.trim() || null
}

function unauthorized() {
  // 统一 401，不区分「设备不存在 / 令牌错误 / 已吊销」，避免探测
  return createError({ statusCode: 401, message: 'Unauthorized' })
}

/**
 * 认证失败：按 IP 记一次失败配额，防止用无效令牌刷库。
 * 正常设备认证成功不消耗这个桶，避免同 NAT 出口互相拖累。
 */
function authFailure(event: H3Event): never {
  const ip = event.context.clientIp || 'unknown'
  enforceRateLimit(event, {
    key: `device-auth-fail:${ip}`,
    capacity: AUTH_FAILURE_LIMIT_PER_MIN,
    refillPerSec: AUTH_FAILURE_LIMIT_PER_MIN / 60,
  })
  throw unauthorized()
}

/**
 * 设备请求签名校验：签名覆盖方法、路径、时间戳、nonce 和请求体哈希。
 * 必须在 handler 读 body 之前完成，验完把原始 body 放进 context 复用。
 */
async function verifyDeviceHmac(
  event: H3Event,
  device: { id: number, hmacSecretEnc?: string | null },
) {
  const declaredLength = Number(getHeader(event, 'content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    throw createError({ statusCode: 413, message: '请求体过大' })
  }

  if (!device.hmacSecretEnc) {
    log.error('device.hmac.missing_secret', { deviceId: device.id })
    throw createError({ statusCode: 500, message: '设备签名密钥缺失' })
  }

  let secret: string
  try {
    secret = decryptDeviceSecret(device.hmacSecretEnc)
  } catch (err) {
    log.error('device.hmac.decrypt_failed', {
      deviceId: device.id,
      message: (err as Error).message,
    })
    throw createError({ statusCode: 500, message: '设备签名密钥不可用' })
  }

  // GET/HEAD 没有请求体；h3 的 readRawBody 只接受 payload methods，
  // 对 GET 直接调用会抛 405。设备 GET 的待签名串里 bodyHash 按空串计算。
  const payloadMethod = event.method === 'POST'
    || event.method === 'PUT'
    || event.method === 'PATCH'
    || event.method === 'DELETE'
  const rawBody = payloadMethod ? ((await readRawBody(event, 'utf8')) ?? '') : ''
  // 没有 content-length（chunked）时，靠实际长度兜底
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_BODY_BYTES) {
    throw createError({ statusCode: 413, message: '请求体过大' })
  }
  if (!verifyDeviceSignature(event, device.id, secret, rawBody)) authFailure(event)

  // 交给 handler 复用，避免二次读取请求流
  event.context.rawBody = rawBody
}

/**
 * 设备认证。校验令牌 + 设备状态，成功后把主体挂到 event.context.device。
 * 注意：设备身份只来自凭据，body 里的 deviceId 一律不可信。
 */
export async function requireDevice(
  event: H3Event,
  options: { forceTouch?: boolean, touchSession?: boolean } = {},
): Promise<DevicePrincipal> {
  const token = deviceTokenFromRequest(event)
  if (!token) throw unauthorized()

  const now = new Date()
  const rows = await db
    .select({ device: tables.devices, tokenId: tables.deviceTokens.id })
    .from(tables.deviceTokens)
    .innerJoin(tables.devices, eq(tables.deviceTokens.deviceId, tables.devices.id))
    .where(and(
      eq(tables.deviceTokens.tokenHash, hashDeviceToken(token)),
      isNull(tables.deviceTokens.revokedAt),
      or(isNull(tables.deviceTokens.expiresAt), gt(tables.deviceTokens.expiresAt, now)),
      eq(tables.devices.status, 'active'),
    ))
    .limit(1)

  const row = rows[0]
  if (!row) authFailure(event)

  const device = row.device

  // 单设备写库配额：心跳 + 上报共用
  enforceRateLimit(event, {
    key: `device:${device.id}`,
    capacity: DEVICE_LIMIT_PER_MIN,
    refillPerSec: DEVICE_LIMIT_PER_MIN / 60,
  })

  await verifyDeviceHmac(event, device)

  const principal: DevicePrincipal = {
    id: device.id,
    publicId: device.publicId,
    name: device.name,
    tokenId: row.tokenId,
    heartbeatIntervalSec: device.heartbeatIntervalSec,
    lastSeenAt: device.lastSeenAt ?? null,
    meta: device.meta ?? null,
  }

  event.context.device = principal
  // unlock-status 是状态查询，不刷新在线会话；默认行为不变
  if (options.touchSession !== false) {
    await touchDevice(row.device, row.tokenId, event.context.clientIp ?? null, options.forceTouch)
    await touchDeviceSession(row.device, event.context.clientIp || null)
  }
  return principal
}

/** 心跳/上报都算活跃；写库做节流，避免每请求一次写放大 */
async function touchDevice(
  device: { id: number, lastIp?: string | null },
  tokenId: number,
  ip: string | null,
  force = false,
) {
  const now = new Date()
  const threshold = new Date(now.getTime() - TOUCH_INTERVAL_MS)

  const deviceWhere = force
    ? eq(tables.devices.id, device.id)
    : and(
      eq(tables.devices.id, device.id),
      or(isNull(tables.devices.lastSeenAt), lt(tables.devices.lastSeenAt, threshold)),
    )

  await db
    .update(tables.devices)
    .set({ lastSeenAt: now, lastIp: (ip && ip.trim()) || device.lastIp || null })
    .where(deviceWhere)

  await db
    .update(tables.deviceTokens)
    .set({ lastUsedAt: now })
    .where(and(
      eq(tables.deviceTokens.id, tokenId),
      or(isNull(tables.deviceTokens.lastUsedAt), lt(tables.deviceTokens.lastUsedAt, threshold)),
    ))
}

/**
 * 在线 = 最近一次活跃在 2.5 个心跳周期内。
 * 不存 is_online 布尔值：它一定会过期，而且多实例下没人负责翻转它。
 */
export function isDeviceOnline(device: { lastSeenAt?: Date | string | null, heartbeatIntervalSec?: number | null }) {
  if (!device.lastSeenAt) return false
  const interval = (Number(device.heartbeatIntervalSec) || 60) * 1000
  return Date.now() - new Date(device.lastSeenAt).getTime() < interval * ONLINE_FACTOR
}

// ---------------------------------------------------------------------------
// 设备模型扩展：kind / transport / siteId / parentId / capabilities（设计 §4.1）
// ---------------------------------------------------------------------------

export const DEVICE_KINDS: DeviceKind[] = [
  'terminal',
  'door',
  'lamp',
  'speaker',
  'display',
  'sensor',
  'gateway',
]

export const DEVICE_TRANSPORTS: DeviceTransport[] = ['http', 'ws', 'mqtt', 'local']

export function parseDeviceKind(value: unknown, fallback: DeviceKind = 'terminal'): DeviceKind {
  if (value === undefined || value === null || value === '') return fallback
  const kind = String(value).trim() as DeviceKind
  if (!DEVICE_KINDS.includes(kind)) {
    throw createError({ statusCode: 400, message: `kind 只能是 ${DEVICE_KINDS.join(' / ')}` })
  }
  return kind
}

export function parseDeviceTransport(value: unknown, fallback: DeviceTransport = 'http'): DeviceTransport {
  if (value === undefined || value === null || value === '') return fallback
  const transport = String(value).trim() as DeviceTransport
  if (!DEVICE_TRANSPORTS.includes(transport)) {
    throw createError({ statusCode: 400, message: `transport 只能是 ${DEVICE_TRANSPORTS.join(' / ')}` })
  }
  return transport
}

export function defaultCapabilitiesFor(kind: DeviceKind): string[] {
  return [...(DEVICE_CAPABILITIES_BY_KIND[kind] ?? [])]
}

/** 可选的数字 id：空串/null 归一为 null；给了非法值直接 400 */
export function parseOptionalId(value: unknown, field: string): number | null {
  if (value === undefined || value === null || value === '') return null
  const id = Number(value)
  if (!Number.isInteger(id) || id <= 0) {
    throw createError({ statusCode: 400, message: `${field} 无效` })
  }
  return id
}

/**
 * capabilities 必须是该 kind 白名单的子集；未提供返回 null（由调用方决定默认/保留），
 * 显式给空数组按“恢复 kind 默认能力”处理。
 */
export function normalizeDeviceCapabilities(value: unknown, kind: DeviceKind): string[] | null {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value)) {
    throw createError({ statusCode: 400, message: 'capabilities 必须是字符串数组' })
  }

  const allowed = defaultCapabilitiesFor(kind)
  const allowedSet = new Set(allowed)
  const seen = new Set<string>()
  const capabilities: string[] = []

  for (const item of value) {
    if (typeof item !== 'string') {
      throw createError({ statusCode: 400, message: 'capabilities 必须是字符串数组' })
    }
    const capability = item.trim()
    if (!capability || seen.has(capability)) continue
    if (!allowedSet.has(capability)) {
      throw createError({
        statusCode: 400,
        message: `capability ${capability} 不属于 ${kind} 的白名单（${allowed.join(', ')}）`,
      })
    }
    seen.add(capability)
    capabilities.push(capability)
  }

  // 空数组 = 按 kind 默认；避免设备出现“什么都不能做”的不可用状态
  return capabilities.length ? capabilities : allowed
}

export async function assertDeviceSiteExists(siteId: number | null) {
  if (siteId === null) return
  const rows = await db
    .select({ id: tables.sites.id })
    .from(tables.sites)
    .where(eq(tables.sites.id, siteId))
    .limit(1)
  if (!rows[0]) {
    throw createError({ statusCode: 400, message: 'siteId 对应的站点不存在' })
  }
}

/** parentId 必须存在、不能指向自己、不能形成环（向上遍历） */
export async function assertDeviceParentValid(parentId: number | null, selfId?: number) {
  if (parentId === null) return
  if (selfId !== undefined && parentId === selfId) {
    throw createError({ statusCode: 400, message: 'parentId 不能指向设备自身' })
  }

  const parentRows = await db
    .select({ id: tables.devices.id, parentId: tables.devices.parentId })
    .from(tables.devices)
    .where(eq(tables.devices.id, parentId))
    .limit(1)

  if (!parentRows[0]) {
    throw createError({ statusCode: 400, message: 'parentId 对应的设备不存在' })
  }

  let cursor = parentRows[0].parentId ?? null
  for (let depth = 0; cursor !== null; depth += 1) {
    if (selfId !== undefined && cursor === selfId) {
      throw createError({ statusCode: 400, message: 'parentId 会形成循环引用' })
    }
    if (depth > 32) {
      throw createError({ statusCode: 400, message: '设备层级过深（>32）' })
    }

    const rows = await db
      .select({ parentId: tables.devices.parentId })
      .from(tables.devices)
      .where(eq(tables.devices.id, cursor))
      .limit(1)

    cursor = rows[0]?.parentId ?? null
  }
}

export function toAdminDevice(row: Record<string, any>) {
  return {
    id: row.id,
    publicId: row.publicId,
    name: row.name,
    model: row.model ?? null,
    location: row.location ?? null,
    status: row.status,
    // 设备模型扩展（设计 §4.1）：能力为空时返回 []，前端可直接做数组判断
    kind: (row.kind ?? 'terminal') as DeviceKind,
    transport: (row.transport ?? 'http') as DeviceTransport,
    siteId: row.siteId ?? null,
    parentId: row.parentId ?? null,
    capabilities: Array.isArray(row.capabilities) ? row.capabilities : [],
    signingKeySet: Boolean(row.hmacSecretEnc),
    online: isDeviceOnline(row),
    heartbeatIntervalSec: row.heartbeatIntervalSec,
    lastSeenAt: toIso(row.lastSeenAt),
    lastIp: row.lastIp ?? null,
    firmware: row.firmware ?? null,
    meta: row.meta ?? null,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  }
}

export function toAdminDeviceToken(row: Record<string, any>) {
  const expired = row.expiresAt ? new Date(row.expiresAt).getTime() <= Date.now() : false
  const revoked = Boolean(row.revokedAt)

  return {
    id: row.id,
    tokenPrefix: row.tokenPrefix,
    label: row.label ?? null,
    active: !revoked && !expired,
    expiresAt: toIso(row.expiresAt),
    lastUsedAt: toIso(row.lastUsedAt),
    revokedAt: toIso(row.revokedAt),
    createdAt: toIso(row.createdAt),
  }
}

/** 签发新令牌，明文只在此处返回一次 */
export async function issueDeviceToken(
  deviceId: number,
  options: { label?: string | null, expiresInDays?: number | null } = {},
) {
  const { token, tokenHash, tokenPrefix } = generateDeviceToken()
  const now = new Date()
  const expiresInDays = Number(options.expiresInDays)
  const expiresAt = Number.isFinite(expiresInDays) && expiresInDays > 0
    ? new Date(now.getTime() + expiresInDays * 86_400_000)
    : null

  const rows = await db.insert(tables.deviceTokens).values({
    deviceId,
    tokenHash,
    tokenPrefix,
    label: options.label ?? null,
    expiresAt,
    createdAt: now,
  }).returning()

  return { token, row: rows[0] as Record<string, any> }
}
