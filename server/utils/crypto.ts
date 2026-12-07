import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'

const KEY_INFO = 'enevts/device-hmac/v1'

/**
 * HMAC 校验需要服务端拿到密钥明文，所以不能像设备令牌那样只存哈希。
 * 这里用 NUXT_APP_SECRET 通过 HKDF 派生 AES-256-GCM 密钥，密钥密文落库。
 * 轮换 NUXT_APP_SECRET 会导致已启用的 HMAC 密钥无法解密，需要重新签发。
 */
function encryptionKey(): Buffer {
  const appSecret = process.env.NUXT_APP_SECRET
  if (!appSecret) {
    throw createError({ statusCode: 500, message: 'NUXT_APP_SECRET 未设置，无法加密设备签名密钥' })
  }

  return Buffer.from(hkdfSync(
    'sha256',
    Buffer.from(appSecret, 'utf8'),
    Buffer.from('enevts', 'utf8'),
    Buffer.from(KEY_INFO, 'utf8'),
    32,
  ))
}

export function generateHmacSecret() {
  return `evt_hmac_${randomBytes(32).toString('base64url')}`
}

export function encryptDeviceSecret(secret: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv)
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
  // iv | authTag | ciphertext
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url')
}

export function decryptDeviceSecret(payload: string): string {
  const raw = Buffer.from(payload, 'base64url')
  if (raw.length < 29) throw new Error('设备签名密钥格式无效')

  const iv = raw.subarray(0, 12)
  const authTag = raw.subarray(12, 28)
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), iv)
  decipher.setAuthTag(authTag)

  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
}
