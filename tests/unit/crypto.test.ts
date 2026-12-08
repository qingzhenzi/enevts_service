import { afterEach, describe, expect, it } from 'vitest'
import { decryptDeviceSecret, encryptDeviceSecret, generateHmacSecret } from '../../server/utils/crypto'

const originalSecret = process.env.NUXT_APP_SECRET

afterEach(() => {
  if (originalSecret === undefined) delete process.env.NUXT_APP_SECRET
  else process.env.NUXT_APP_SECRET = originalSecret
})

describe('device secret encryption', () => {
  it('round-trips a generated HMAC secret', () => {
    process.env.NUXT_APP_SECRET = 'unit-test-app-secret'
    const secret = generateHmacSecret()
    const encrypted = encryptDeviceSecret(secret)

    expect(secret.startsWith('evt_hmac_')).toBe(true)
    expect(encrypted).not.toContain(secret)
    expect(decryptDeviceSecret(encrypted)).toBe(secret)
  })

  it('produces a different ciphertext every time (random IV)', () => {
    process.env.NUXT_APP_SECRET = 'unit-test-app-secret'
    const secret = generateHmacSecret()

    expect(encryptDeviceSecret(secret)).not.toBe(encryptDeviceSecret(secret))
  })

  it('rejects tampered ciphertext', () => {
    process.env.NUXT_APP_SECRET = 'unit-test-app-secret'
    const encrypted = encryptDeviceSecret(generateHmacSecret())
    const tampered = encrypted.slice(0, -4) + 'AAAA'

    expect(() => decryptDeviceSecret(tampered)).toThrow()
  })

  it('refuses to encrypt without NUXT_APP_SECRET', () => {
    delete process.env.NUXT_APP_SECRET
    expect(() => encryptDeviceSecret('x')).toThrow()
  })
})
