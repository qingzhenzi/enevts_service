import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'

const DEFAULT_CONTEXT = 'device-hmac'

/**
 * HMAC 校验需要服务端拿到密钥明文，所以不能像设备令牌那样只存哈希。
 * 这里用 NUXT_APP_SECRET 通过 HKDF 派生 AES-256-GCM 密钥，密钥密文落库。
 * 轮换 NUXT_APP_SECRET 会导致已启用的 HMAC 密钥无法解密，需要重新签发。
 */
function encryptionKey(context: string): Buffer {
  const appSecret = process.env.NUXT_APP_SECRET
  if (!appSecret) {
    throw new Error('NUXT_APP_SECRET 未设置，无法加密敏感字段')
  }

  return Buffer.from(hkdfSync(
    'sha256',
    Buffer.from(appSecret, 'utf8'),
    Buffer.from('enevts', 'utf8'),
    Buffer.from(`enevts/${context}/v1`, 'utf8'),
    32,
  ))
}

export function generateHmacSecret() {
  return `evt_hmac_${randomBytes(32).toString('base64url')}`
}

/** 通用对称加密：iv | authTag | ciphertext，base64url 输出。 */
export function encryptSecret(value: string, context = DEFAULT_CONTEXT): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(context), iv)
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url')
}

export function decryptSecret(payload: string, context = DEFAULT_CONTEXT): string {
  const raw = Buffer.from(payload, 'base64url')
  if (raw.length < 29) throw new Error('密文格式无效')

  const iv = raw.subarray(0, 12)
  const authTag = raw.subarray(12, 28)
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(context), iv)
  decipher.setAuthTag(authTag)

  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
}

export function encryptDeviceSecret(secret: string): string {
  return encryptSecret(secret)
}

export function decryptDeviceSecret(payload: string): string {
  return decryptSecret(payload)
}
