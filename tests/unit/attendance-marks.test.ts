import { describe, expect, it } from 'vitest'
import {
  attendanceMarkReasonLabel,
  effectiveAttendanceMark,
  isAttendanceMarkReason,
} from '../../shared/attendance'

function mark(slotKey: string, updatedAt: string, reason = 'leave') {
  return { slotKey, updatedAt, reason }
}

describe('attendance mark reasons', () => {
  it('recognizes known reasons and labels them in Chinese', () => {
    expect(isAttendanceMarkReason('leave')).toBe(true)
    expect(isAttendanceMarkReason('business')).toBe(true)
    expect(isAttendanceMarkReason('unknown')).toBe(false)
    expect(isAttendanceMarkReason(undefined)).toBe(false)
    expect(attendanceMarkReasonLabel('leave')).toBe('请假')
    expect(attendanceMarkReasonLabel('sick')).toBe('病假')
    expect(attendanceMarkReasonLabel('other')).toBe('其他')
  })
})

describe('effectiveAttendanceMark', () => {
  it('returns null when nothing is marked', () => {
    expect(effectiveAttendanceMark({ day: null, slots: {} }, 'morning')).toBeNull()
  })

  it('prefers the slot mark over the day mark when only the slot is marked', () => {
    const slot = mark('morning', '2026-12-23T01:00:00.000Z')
    expect(effectiveAttendanceMark({ day: null, slots: { morning: slot } }, 'morning')).toBe(slot)
  })

  it('falls back to the day mark for slots without their own mark', () => {
    const day = mark('', '2026-12-23T01:00:00.000Z')
    expect(effectiveAttendanceMark({ day, slots: {} }, 'afternoon')).toBe(day)
  })

  it('shows the most recently updated mark when slot and day marks coexist', () => {
    const olderSlot = mark('morning', '2026-12-23T01:00:00.000Z', 'leave')
    const newerDay = mark('', '2026-12-23T02:00:00.000Z', 'remote')
    expect(
      effectiveAttendanceMark({ day: newerDay, slots: { morning: olderSlot } }, 'morning'),
    ).toBe(newerDay)

    const newerSlot = mark('morning', '2026-12-23T03:00:00.000Z', 'sick')
    expect(
      effectiveAttendanceMark({ day: newerDay, slots: { morning: newerSlot } }, 'morning'),
    ).toBe(newerSlot)
  })

  it('prefers the slot mark on an updatedAt tie', () => {
    const slot = mark('morning', '2026-12-23T01:00:00.000Z', 'leave')
    const day = mark('', '2026-12-23T01:00:00.000Z', 'remote')
    expect(effectiveAttendanceMark({ day, slots: { morning: slot } }, 'morning')).toBe(slot)
  })
})
