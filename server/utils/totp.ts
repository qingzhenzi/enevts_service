import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * TOTP（RFC 6238，SHA-1 / 6 位 / 30 秒）与一次性恢复码。
 *
 * 只依赖 node:crypto，不引第三方库；密钥由调用方用 NUXT_APP_SECRET 加密后落库。
 */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
export const TOTP_DIGITS = 6
export const TOTP_PERIOD_SEC = 30
export const TOTP_WINDOW = 1

export function base32Encode(buffer: Buffer): string {
  let bits = 0
  let value = 0
  let output = ''

  for (const byte of buffer) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      output += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }

  if (bits > 0) {
    output += ALPHABET[(value << (5 - bits)) & 31]
  }

  return output
}

export function base32Decode(input: string): Buffer {
  const clean = input.trim().toUpperCase().replace(/[\s=-]/g, '')
  if (!clean) throw new Error('空的 base32 字符串')

  let bits = 0
  let value = 0
  const bytes: number[] = []

  for (const char of clean) {
    const index = ALPHABET.indexOf(char)
    if (index === -1) throw new Error('base32 字符串包含非法字符')

    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }

  return Buffer.from(bytes)
}

export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20))
}

function hotp(secret: Buffer, counter: number, digits = TOTP_DIGITS): string {
  const counterBuffer = Buffer.alloc(8)
  counterBuffer.writeUInt32BE(Math.floor(counter / 0x1_0000_0000), 0)
  counterBuffer.writeUInt32BE(counter >>> 0, 4)

  const digest = createHmac('sha1', secret).update(counterBuffer).digest()
  const offset = digest[digest.length - 1] & 0x0f
  const binary = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff)

  return String(binary % 10 ** digits).padStart(digits, '0')
}

export function totpCode(secret: string, step: number, digits = TOTP_DIGITS): string {
  return hotp(base32Decode(secret), step, digits)
}

/**
 * 校验动态码。返回命中的时间步（用于防重放）；不匹配返回 null。
 *
 * `lastStep` 之后的时间步才有效，避免同一组 6 位码在窗口内重复使用。
 */
export function verifyTotp(
  secret: string,
  code: string,
  options: { lastStep?: number, window?: number, at?: number, digits?: number } = {},
): number | null {
  const { lastStep = 0, window = TOTP_WINDOW, at = Date.now(), digits = TOTP_DIGITS } = options
  const normalized = String(code ?? '').replace(/\D/g, '')
  if (normalized.length !== digits) return null

  const step = Math.floor(at / 1000 / TOTP_PERIOD_SEC)

  for (let offset = -window; offset <= window; offset++) {
    const candidateStep = step + offset
    if (candidateStep <= lastStep) continue

    const expected = Buffer.from(hotp(base32Decode(secret), candidateStep, digits))
    const actual = Buffer.from(normalized)
    if (expected.length === actual.length && timingSafeEqual(expected, actual)) {
      return candidateStep
    }
  }

  return null
}

export function otpauthUrl(options: { secret: string, account: string, issuer?: string }): string {
  const issuer = options.issuer ?? 'Enevts'
  const label = encodeURIComponent(`${issuer}:${options.account}`)
  const params = new URLSearchParams({
    secret: options.secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SEC),
  })

  return `otpauth://totp/${label}?${params.toString()}`
}

/** 恢复码归一化：去空格/短横线、转大写。 */
export function normalizeRecoveryCode(code: string): string {
  return String(code ?? '').toUpperCase().replace(/[^A-Z2-7]/g, '')
}

export function hashRecoveryCode(code: string): string {
  return createHash('sha256').update(normalizeRecoveryCode(code)).digest('hex')
}

export function generateRecoveryCodes(count = 10): { codes: string[], hashes: string[] } {
  const codes: string[] = []
  const hashes: string[] = []

  while (codes.length < count) {
    const raw = base32Encode(randomBytes(10)).slice(0, 10)
    const display = `${raw.slice(0, 5)}-${raw.slice(5)}`
    if (codes.includes(display)) continue
    codes.push(display)
    hashes.push(hashRecoveryCode(display))
  }

  return { codes, hashes }
}

/** 命中返回剩余哈希数组（已消费掉命中的那个），否则返回 null。 */
export function consumeRecoveryCode(code: string, hashes: string[]): string[] | null {
  const target = Buffer.from(hashRecoveryCode(code), 'hex')

  for (let i = 0; i < hashes.length; i++) {
    const candidate = Buffer.from(hashes[i] ?? '', 'hex')
    if (candidate.length !== target.length) continue
    if (timingSafeEqual(candidate, target)) {
      return hashes.filter((_, index) => index !== i)
    }
  }

  return null
}
