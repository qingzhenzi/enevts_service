import { createHash, randomBytes } from 'node:crypto'
import type { H3Event } from 'h3'
import { and, eq, gt, isNull, lt, or } from 'drizzle-orm'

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

  const rawBody = (await readRawBody(event, 'utf8')) ?? ''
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
  options: { forceTouch?: boolean } = {},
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
  }

  event.context.device = principal
  await touchDevice(row.device, row.tokenId, event.context.clientIp ?? null, options.forceTouch)
  await touchDeviceSession(row.device, event.context.clientIp || null)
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

export function toAdminDevice(row: Record<string, any>) {
  return {
    id: row.id,
    publicId: row.publicId,
    name: row.name,
    model: row.model ?? null,
    location: row.location ?? null,
    status: row.status,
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
