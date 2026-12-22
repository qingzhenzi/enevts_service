import { and, eq, gt, isNull, or } from 'drizzle-orm'
import { toIso } from '../../../utils/datetime'

/**
 * 临时终端密钥自动拉取：只填设备 Token 时，凭令牌本身换回 HMAC 密钥。
 * 严格限定三点后才开放：
 * 1) 令牌必须是固定虚拟设备「网页临时终端」（web-temp-terminal）的；
 * 2) 令牌必须有过期时间且未过期、未吊销（正式设备令牌无此条件，拉取会被拒绝）；
 * 3) 设备仍处于启用状态。
 * 正式设备不开放此口：否则令牌一旦泄露就等于密钥泄露，HMAC 签名形同虚设。
 * 拉取成功后客户端仍按常规流程用密钥做 HMAC 签名注册，后续请求口径不变。
 */
export default defineEventHandler(async (event) => {
  const token = String(getHeader(event, 'authorization') ?? '')
    .replace(/^Bearer\s+/i, '')
    .trim()
  if (!token) {
    throw createError({ statusCode: 401, message: '缺少设备令牌' })
  }

  const now = new Date()
  const rows = await db
    .select({
      device: tables.devices,
      expiresAt: tables.deviceTokens.expiresAt,
    })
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
  if (!row || row.device.publicId !== 'web-temp-terminal' || !row.expiresAt || !row.device.hmacSecretEnc) {
    throw createError({
      statusCode: 401,
      message: '该令牌不是限时临时终端令牌，无法自动拉取密钥，请同时填写 HMAC 密钥',
    })
  }

  return {
    secret: decryptDeviceSecret(row.device.hmacSecretEnc),
    expiresAt: toIso(row.expiresAt),
    device: { publicId: row.device.publicId, name: row.device.name },
  }
})
