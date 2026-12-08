import { describe, expect, it } from 'vitest'
import { newPersonCode, newPersonUid } from '../../server/utils/person'

describe('person code', () => {
  it('generates per_ prefixed codes', () => {
    expect(newPersonCode()).toMatch(/^per_[0-9a-f]{10}$/)
  })

  it('generates distinct codes', () => {
    const codes = new Set(Array.from({ length: 500 }, () => newPersonCode()))
    expect(codes.size).toBe(500)
  })

  it('generates device-facing uids automatically', () => {
    expect(newPersonUid()).toMatch(/^u_[0-9a-f]{12}$/)

    const uids = new Set(Array.from({ length: 500 }, () => newPersonUid()))
    expect(uids.size).toBe(500)
  })
})
