import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

/**
 * 本地账号密码哈希：scrypt + 每用户随机盐。
 *
 * 存储格式：`scrypt$N$r$p$<salt base64url>$<hash base64url>`，
 * 解析失败一律视为「密码不可用」，不抛出、不泄露细节。
 */
const N = 16_384
const R = 8
const P = 1
const KEY_LEN = 64
const MAX_MEM = 64 * 1024 * 1024
const SALT_BYTES = 16

export const PASSWORD_MIN_LENGTH = 10
export const PASSWORD_MAX_LENGTH = 200

function derive(password: string, salt: Buffer, n: number, r: number, p: number) {
  return scryptSync(password.normalize('NFKC'), salt, KEY_LEN, { N: n, r, p, maxmem: MAX_MEM })
}

export function hashLocalPassword(password: string): string {
  const salt = randomBytes(SALT_BYTES)
  const hash = derive(password, salt, N, R, P)
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64url')}$${hash.toString('base64url')}`
}

export function verifyLocalPassword(password: string, stored: string | null | undefined): boolean {
  if (!stored) return false

  const parts = stored.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false

  const n = Number(parts[1])
  const r = Number(parts[2])
  const p = Number(parts[3])
  if (![n, r, p].every(Number.isSafeInteger) || n < 1024 || n > 1 << 20 || r < 1 || r > 16 || p < 1 || p > 4) {
    return false
  }

  let salt: Buffer
  let expected: Buffer
  try {
    salt = Buffer.from(parts[4], 'base64url')
    expected = Buffer.from(parts[5], 'base64url')
  } catch {
    return false
  }
  if (salt.length < 8 || expected.length < 16) return false

  try {
    const actual = derive(password, salt, n, r, p)
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

/** 返回不满足策略的原因；满足时返回 null。 */
export function passwordIssue(password: unknown): string | null {
  if (typeof password !== 'string') return '密码必须是字符串'
  if (password.length < PASSWORD_MIN_LENGTH) return `密码至少 ${PASSWORD_MIN_LENGTH} 位`
  if (password.length > PASSWORD_MAX_LENGTH) return `密码不能超过 ${PASSWORD_MAX_LENGTH} 位`
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) return '密码必须同时包含字母和数字'
  return null
}
