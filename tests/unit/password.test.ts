import { describe, expect, it } from 'vitest'
import {
  PASSWORD_MIN_LENGTH,
  hashLocalPassword,
  passwordIssue,
  verifyLocalPassword,
} from '../../server/utils/password'

describe('password hashing', () => {
  it('verifies a correct password', () => {
    const hash = hashLocalPassword('correct-horse-42')
    expect(hash.startsWith('scrypt$')).toBe(true)
    expect(verifyLocalPassword('correct-horse-42', hash)).toBe(true)
  })

  it('rejects wrong, empty and null hashes', () => {
    const hash = hashLocalPassword('correct-horse-42')
    expect(verifyLocalPassword('wrong-horse-42', hash)).toBe(false)
    expect(verifyLocalPassword('', hash)).toBe(false)
    expect(verifyLocalPassword('correct-horse-42', null)).toBe(false)
    expect(verifyLocalPassword('correct-horse-42', '')).toBe(false)
  })

  it('uses a random salt (same password, different hash)', () => {
    const a = hashLocalPassword('same-password-9')
    const b = hashLocalPassword('same-password-9')
    expect(a).not.toEqual(b)
    expect(verifyLocalPassword('same-password-9', a)).toBe(true)
    expect(verifyLocalPassword('same-password-9', b)).toBe(true)
  })

  it('rejects malformed hashes without throwing', () => {
    expect(verifyLocalPassword('x', 'not-a-hash')).toBe(false)
    expect(verifyLocalPassword('x', 'scrypt$0$0$0$@@$@@')).toBe(false)
    expect(verifyLocalPassword('x', 'bcrypt$16384$8$1$aaa$bbb')).toBe(false)
  })

  it('normalizes unicode before hashing', () => {
    const hash = hashLocalPassword('pässwörd-42')
    // NFKC: ä 的分解/合成形式都等价
    expect(verifyLocalPassword('pa\u0308sswo\u0308rd-42', hash)).toBe(true)
  })
})

describe('password policy', () => {
  it('accepts a compliant password', () => {
    expect(passwordIssue('abcdefgh12')).toBeNull()
  })

  it('requires minimum length', () => {
    expect(passwordIssue('abc12')).toBe(`密码至少 ${PASSWORD_MIN_LENGTH} 位`)
  })

  it('requires letters and digits', () => {
    expect(passwordIssue('abcdefghij')).toBe('密码必须同时包含字母和数字')
    expect(passwordIssue('1234567890')).toBe('密码必须同时包含字母和数字')
  })

  it('rejects non-strings', () => {
    expect(passwordIssue(123)).toBe('密码必须是字符串')
  })
})
