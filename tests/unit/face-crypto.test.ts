import { describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import {
  decryptTemplate,
  deriveKek,
  encryptTemplate,
  nextTemplateVersion,
  TemplateCryptoError,
} from '../../face-service/src/crypto'

function payload(dim = 128) {
  return {
    v: 1 as const,
    dim,
    embedding: Array.from({ length: dim }, (_, i) => Math.sin(i)),
    model: 'mock',
    createdAt: new Date().toISOString(),
  }
}

describe('face template envelope encryption', () => {
  it('round-trips a template', () => {
    const master = randomBytes(32)
    const kek = deriveKek(master)
    const encrypted = encryptTemplate(payload(), kek)

    expect(encrypted.keyWrapped).not.toBe(encrypted.ciphertext)
    const decrypted = decryptTemplate(encrypted.keyWrapped, encrypted.ciphertext, [kek])
    expect(decrypted.payload.dim).toBe(128)
    expect(decrypted.payload.embedding).toHaveLength(128)
    expect(decrypted.kekIndex).toBe(0)
  })

  it('fails with the wrong master key', () => {
    const kek = deriveKek(randomBytes(32))
    const encrypted = encryptTemplate(payload(), kek)
    const other = deriveKek(randomBytes(32))
    expect(() => decryptTemplate(encrypted.keyWrapped, encrypted.ciphertext, [other])).toThrow(TemplateCryptoError)
  })

  it('fails on tampered ciphertext', () => {
    const kek = deriveKek(randomBytes(32))
    const encrypted = encryptTemplate(payload(), kek)
    const raw = Buffer.from(encrypted.ciphertext, 'base64url')
    raw[raw.length - 1] ^= 0xff
    expect(() => decryptTemplate(encrypted.keyWrapped, raw.toString('base64url'), [kek])).toThrow(/解密失败/)
  })

  it('falls back to a previous master key', () => {
    const oldKek = deriveKek(randomBytes(32))
    const newKek = deriveKek(randomBytes(32))
    const encrypted = encryptTemplate(payload(64), oldKek)
    const decrypted = decryptTemplate(encrypted.keyWrapped, encrypted.ciphertext, [newKek, oldKek])
    expect(decrypted.kekIndex).toBe(1)
    expect(decrypted.payload.dim).toBe(64)
  })

  it('never emits a decreasing template version', () => {
    const version = nextTemplateVersion(100)
    expect(version).toBeGreaterThan(100)
    expect(nextTemplateVersion(version)).toBeGreaterThan(version)
  })
})
