import { describe, expect, it } from 'vitest'
import { checkinDirectionLabel, normalizeCheckinDirection } from '../../server/utils/checkin'

describe('check-in direction', () => {
  it('normalizes in/out and aliases', () => {
    expect(normalizeCheckinDirection('in')).toBe('in')
    expect(normalizeCheckinDirection('enter')).toBe('in')
    expect(normalizeCheckinDirection('checkin')).toBe('in')
    expect(normalizeCheckinDirection('进入')).toBe('in')

    expect(normalizeCheckinDirection('out')).toBe('out')
    expect(normalizeCheckinDirection('leave')).toBe('out')
    expect(normalizeCheckinDirection('checkout')).toBe('out')
    expect(normalizeCheckinDirection('离开')).toBe('out')
  })

  it('returns null when absent and undefined when invalid', () => {
    expect(normalizeCheckinDirection(undefined)).toBeNull()
    expect(normalizeCheckinDirection(null)).toBeNull()
    expect(normalizeCheckinDirection('')).toBeNull()
    expect(normalizeCheckinDirection('sideways')).toBeUndefined()
    expect(normalizeCheckinDirection(123)).toBeUndefined()
  })

  it('labels directions', () => {
    expect(checkinDirectionLabel('in')).toBe('进入')
    expect(checkinDirectionLabel('out')).toBe('离开')
    expect(checkinDirectionLabel(null)).toBe('—')
  })
})
