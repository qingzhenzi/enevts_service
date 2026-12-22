import { and, eq, isNull } from 'drizzle-orm'

/**
 * 网页临时终端签发（管理员）：人员库页「临时终端」按钮调用。
 * 复用一台固定的虚拟设备「网页临时终端」：每次签发吊销其旧令牌、签发一个带过期时间
 * （默认 2 小时）的新令牌，明文令牌 + HMAC 密钥只返回这一次给当前浏览器自动注册为终端；
 * 到期后服务端在 requireDevice 的 expiresAt 校验处拒绝，浏览器端也自动退出登录态。
 */
const TEMP_PUBLIC_ID = 'web-temp-terminal'
const DEFAULT_MINUTES = 120
const MAX_MINUTES = 24 * 60

export default defineEventHandler(async (event) => {
  await requireAdmin(event)
  const body = await readObjectBody(event).catch(() => ({} as Record<string, unknown>))
  const rawMinutes = Number(body.minutes ?? DEFAULT_MINUTES)
  const minutes = Number.isFinite(rawMinutes)
    ? Math.min(MAX_MINUTES, Math.max(5, Math.floor(rawMinutes)))
    : DEFAULT_MINUTES

  const now = new Date()
  const expiresAt = new Date(now.getTime() + minutes * 60_000)

  const existing = await db
    .select()
    .from(tables.devices)
    .where(eq(tables.devices.publicId, TEMP_PUBLIC_ID))
    .limit(1)
  let device = existing[0] as Record<string, any> | undefined

  if (!device) {
    const secret = generateHmacSecret()
    const inserted = await db.insert(tables.devices).values({
      publicId: TEMP_PUBLIC_ID,
      name: '网页临时终端',
      model: 'Web 临时终端（后台自动签发）',
      status: 'active',
      kind: 'terminal',
      transport: 'http',
      capabilities: defaultCapabilitiesFor('terminal'),
      hmacSecretEnc: encryptDeviceSecret(secret),
      heartbeatIntervalSec: 60,
      createdAt: now,
      updatedAt: now,
    }).returning()
    device = inserted[0]
  }

  if (!device || device.status !== 'active') {
    throw createError({ statusCode: 409, message: '网页临时终端设备已被停用，请先在「设备」页启用后再签发' })
  }
  if (!device.hmacSecretEnc) {
    throw createError({ statusCode: 500, message: '网页临时终端设备缺少签名密钥，请在「设备」页重置凭据' })
  }

  // 重新签发即吊销旧令牌：之前浏览器标签里打开的临时终端立即失效。
  await db.update(tables.deviceTokens)
    .set({ revokedAt: now })
    .where(and(
      eq(tables.deviceTokens.deviceId, device.id),
      isNull(tables.deviceTokens.revokedAt),
    ))

  const { token, tokenHash, tokenPrefix } = generateDeviceToken()
  await db.insert(tables.deviceTokens).values({
    deviceId: device.id,
    tokenHash,
    tokenPrefix,
    label: `临时终端 ${minutes} 分钟`,
    expiresAt,
    createdAt: now,
  })

  event.context.audit = {
    targetType: 'device',
    targetId: device.id,
    meta: { tempTerminal: true, minutes, expiresAt: expiresAt.toISOString() },
  }

  return {
    token,
    secret: decryptDeviceSecret(device.hmacSecretEnc),
    expiresAt: expiresAt.toISOString(),
    minutes,
    device: { publicId: device.publicId, name: device.name },
  }
})
