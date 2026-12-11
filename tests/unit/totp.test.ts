import { describe, expect, it } from 'vitest'
import {
  base32Decode,
  base32Encode,
  consumeRecoveryCode,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  normalizeRecoveryCode,
  otpauthUrl,
  totpCode,
  verifyTotp,
} from '../../server/utils/totp'

// RFC 6238 附录 B 的 SHA-1 测试密钥（ASCII "12345678901234567890"）
const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890'))

describe('base32', () => {
  it('round-trips raw bytes', () => {
    const raw = Buffer.from('hello enevts totp')
    expect(base32Decode(base32Encode(raw)).equals(raw)).toBe(true)
  })

  it('decodes the RFC secret', () => {
    expect(base32Decode(RFC_SECRET).toString()).toBe('12345678901234567890')
  })

  it('keeps the generated secret decodable', () => {
    const secret = generateTotpSecret()
    expect(secret.length).toBeGreaterThanOrEqual(32)
    expect(base32Decode(secret).length).toBe(20)
  })
})

describe('TOTP (RFC 6238)', () => {
  const vectors: Array<[number, string]> = [
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
    [20000000000, '353130'],
  ]

  it('matches the RFC 6-digit codes', () => {
    for (const [at, expected] of vectors) {
      const step = Math.floor(at / 30)
      expect(totpCode(RFC_SECRET, step)).toBe(expected)
    }
  })

  it('verifies codes within the window', () => {
    const at = 1111111109 * 1000
    // ±1 个时间步都接受
    for (const offset of [-1, 0, 1]) {
      const code = totpCode(RFC_SECRET, Math.floor(1111111109 / 30) + offset)
      expect(verifyTotp(RFC_SECRET, code, { at, lastStep: 0 })).not.toBeNull()
    }
  })

  it('rejects codes outside the window', () => {
    const at = 1111111109 * 1000
    const code = totpCode(RFC_SECRET, Math.floor(1111111109 / 30) + 3)
    expect(verifyTotp(RFC_SECRET, code, { at, lastStep: 0 })).toBeNull()
  })

  it('rejects replay of an already used step', () => {
    const at = 1111111109 * 1000
    const step = Math.floor(1111111109 / 30)
    const code = totpCode(RFC_SECRET, step)
    expect(verifyTotp(RFC_SECRET, code, { at, lastStep: step })).toBeNull()
  })

  it('rejects malformed codes', () => {
    expect(verifyTotp(RFC_SECRET, '')).toBeNull()
    expect(verifyTotp(RFC_SECRET, '12345')).toBeNull()
    expect(verifyTotp(RFC_SECRET, 'abcdef')).toBeNull()
  })
})

describe('otpauth url', () => {
  it('builds a scannable URI', () => {
    const url = otpauthUrl({ secret: 'JBSWY3DPEHPK3PXP', account: 'a@example.com' })
    expect(url.startsWith('otpauth://totp/Enevts%3Aa%40example.com?')).toBe(true)
    expect(url).toContain('secret=JBSWY3DPEHPK3PXP')
    expect(url).toContain('issuer=Enevts')
    expect(url).toContain('digits=6')
    expect(url).toContain('period=30')
  })
})

describe('recovery codes', () => {
  it('generates 10 unique display codes and hashes', () => {
    const { codes, hashes } = generateRecoveryCodes()
    expect(codes).toHaveLength(10)
    expect(new Set(codes).size).toBe(10)
    expect(hashes).toHaveLength(10)
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/)
      expect(hashRecoveryCode(code)).toHaveLength(64)
    }
  })

  it('normalizes separators and case', () => {
    expect(normalizeRecoveryCode(' abcde-fghij ')).toBe('ABCDEFGHIJ')
    expect(hashRecoveryCode('ABCDE-FGHIJ')).toBe(hashRecoveryCode('abcde fghij'))
    expect(hashRecoveryCode('ABCDE-FGHIJ')).toBe(hashRecoveryCode('ABCDEFGHIJ'))
  })

  it('consumes a code exactly once', () => {
    const { codes, hashes } = generateRecoveryCodes(3)
    const remaining = consumeRecoveryCode(codes[1], hashes)
    expect(remaining).not.toBeNull()
    expect(remaining).toHaveLength(2)
    expect(consumeRecoveryCode(codes[1], remaining!)).toBeNull()
    expect(consumeRecoveryCode(codes[0], remaining!)).not.toBeNull()
  })

  it('rejects unknown codes', () => {
    const { hashes } = generateRecoveryCodes(2)
    expect(consumeRecoveryCode('ZZZZZ-ZZZZZ', hashes)).toBeNull()
  })
})
