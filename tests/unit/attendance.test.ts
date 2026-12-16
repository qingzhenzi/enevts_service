import { describe, expect, it } from 'vitest'
import {
  attendanceSlotAt,
  attendanceSlotTime,
  buildAttendanceMatrix,
  buildAttendanceSheetRow,
  buildAttendanceTrend,
  groupAttendanceSessions,
  shanghaiTime,
  validateAttendanceSlots,
  type AttendanceEventRow,
} from '../../shared/attendance'

function event(overrides: Partial<AttendanceEventRow> = {}): AttendanceEventRow {
  return {
    id: 1,
    occurredAt: '2026-12-10T01:05:00.000Z',
    direction: 'in',
    personId: 1,
    personUid: 'U1',
    personName: '张三',
    personDepartment: '研发部',
    deviceId: 7,
    deviceName: '演示打卡机',
    devicePublicId: 'dev_demo',
    clientEventId: null,
    sourceIp: null,
    meta: null,
    ...overrides,
  }
}

describe('attendance aggregation', () => {
  it('formats times in Asia/Shanghai', () => {
    expect(shanghaiTime(new Date('2026-12-10T01:05:00.000Z'))).toBe('09:05')
    expect(shanghaiTime(new Date('2026-12-10T16:05:00.000Z'))).toBe('00:05')
  })

  it('groups events into one person/day session with first in and last out', () => {
    const sessions = groupAttendanceSessions([
      event({ id: 2, occurredAt: '2026-12-10T10:05:00.000Z', direction: 'out' }),
      event({ id: 1, occurredAt: '2026-12-10T01:05:00.000Z', direction: 'in' }),
    ], '2026-12-10')

    expect(sessions).toHaveLength(1)
    const session = sessions[0]!
    expect(session.date).toBe('2026-12-10')
    expect(session.count).toBe(2)
    expect(session.inCount).toBe(1)
    expect(session.outCount).toBe(1)
    expect(shanghaiTime(session.firstIn!)).toBe('09:05')
    expect(shanghaiTime(session.lastOut!)).toBe('18:05')
    expect(session.workSeconds).toBe(9 * 3600)
    expect(session.state).toBe('left')
    expect(session.inside).toBe(false)
    expect(session.punches.map(punch => punch.id)).toEqual([1, 2])
  })

  it('marks today\'s last-in session as inside and old last-in as missing-out', () => {
    const today = groupAttendanceSessions([
      event({ occurredAt: '2026-12-10T01:00:00.000Z', direction: 'in' }),
    ], '2026-12-10')[0]!
    expect(today.state).toBe('inside')
    expect(today.inside).toBe(true)

    const yesterday = groupAttendanceSessions([
      event({ occurredAt: '2026-12-09T01:00:00.000Z', direction: 'in' }),
    ], '2026-12-10')[0]!
    expect(yesterday.state).toBe('missing-out')
    expect(yesterday.inside).toBe(false)
  })

  it('sorts sessions by date and last activity, and keeps unknown directions', () => {
    const sessions = groupAttendanceSessions([
      event({ id: 1, personId: 1, occurredAt: '2026-12-09T01:00:00.000Z', direction: null }),
      event({ id: 2, personId: 2, occurredAt: '2026-12-10T02:00:00.000Z', direction: 'in' }),
      event({ id: 3, personId: 2, occurredAt: '2026-12-10T03:00:00.000Z', direction: null }),
    ], '2026-12-10')

    expect(sessions.map(session => session.person.id)).toEqual([2, 1])
    expect(sessions[0]!.unknownCount).toBe(1)
    expect(sessions[0]!.state).toBe('unknown')
    expect(sessions[0]!.inCount).toBe(1)
    expect(sessions[1]!.state).toBe('unknown')
  })

  it('zero-fills trend days and counts distinct people per day', () => {
    const sessions = groupAttendanceSessions([
      event({ id: 1, personId: 1, occurredAt: '2026-12-08T01:00:00.000Z', direction: 'in' }),
      event({ id: 2, personId: 1, occurredAt: '2026-12-08T10:00:00.000Z', direction: 'out' }),
      event({ id: 3, personId: 2, occurredAt: '2026-12-08T02:00:00.000Z', direction: 'in' }),
    ], '2026-12-10')

    const trend = buildAttendanceTrend(['2026-12-08', '2026-12-09', '2026-12-10'], sessions)
    expect(trend).toEqual([
      { date: '2026-12-08', persons: 2, events: 3, inCount: 2, outCount: 1 },
      { date: '2026-12-09', persons: 0, events: 0, inCount: 0, outCount: 0 },
      { date: '2026-12-10', persons: 0, events: 0, inCount: 0, outCount: 0 },
    ])
  })

  it('aligns matrix cells to days and sorts people by last activity', () => {
    const sessions = groupAttendanceSessions([
      event({ id: 1, personId: 1, occurredAt: '2026-12-08T01:00:00.000Z', direction: 'in' }),
      event({ id: 2, personId: 1, occurredAt: '2026-12-08T10:00:00.000Z', direction: 'out' }),
      event({ id: 3, personId: 2, occurredAt: '2026-12-10T02:00:00.000Z', direction: 'in' }),
    ], '2026-12-10')

    const matrix = buildAttendanceMatrix(sessions, ['2026-12-08', '2026-12-09', '2026-12-10'], 1)
    expect(matrix.totalPeople).toBe(2)
    expect(matrix.truncatedPeople).toBe(1)
    expect(matrix.people).toHaveLength(1)
    expect(matrix.people[0]!.id).toBe(2)
    expect(matrix.people[0]!.cells[0]).toBeNull()
    expect(matrix.people[0]!.cells[2]!.firstInTime).toBe('10:00')
    expect(matrix.people[0]!.arrivalDays).toBe(1)

    const all = buildAttendanceMatrix(sessions, ['2026-12-08', '2026-12-09', '2026-12-10'], 10)
    const person1 = all.people.find(person => person.id === 1)!
    expect(person1.presenceDays).toBe(1)
    expect(person1.cells[0]!.lastOutTime).toBe('18:00')
  })
})

describe('attendance sheet by slot', () => {
  const person = { id: 1, uid: 'U1', name: '张三', department: '研发部' }

  it('counts a full-day interval as present in all three slots', () => {
    const row = buildAttendanceSheetRow(person, [
      event({ occurredAt: '2026-12-10T01:05:00.000Z', direction: 'in' }),
      event({ id: 2, occurredAt: '2026-12-10T10:05:00.000Z', direction: 'out' }),
    ], '2026-12-10', new Date('2026-12-10T12:00:00.000Z'))

    expect(row.arrived).toBe(true)
    expect(row.state).toBe('left')
    expect(row.slots.morning).toMatchObject({ state: 'present', time: '09:05' })
    expect(row.slots.noon).toMatchObject({ state: 'present', time: null })
    expect(row.slots.afternoon).toMatchObject({ state: 'present', time: '18:05' })
  })

  it('marks today\'s future slots separately and keeps the person inside', () => {
    const row = buildAttendanceSheetRow(person, [
      event({ occurredAt: '2026-12-10T01:00:00.000Z', direction: 'in' }),
    ], '2026-12-10', new Date('2026-12-10T02:00:00.000Z'))

    expect(row.state).toBe('inside')
    expect(row.slots.morning.state).toBe('present')
    expect(row.slots.noon.state).toBe('future')
    expect(row.slots.afternoon.state).toBe('future')
  })

  it('marks absent people and future slots when there are no punches', () => {
    const row = buildAttendanceSheetRow(person, [], '2026-12-10', new Date('2026-12-10T02:00:00.000Z'))

    expect(row.arrived).toBe(false)
    expect(row.state).toBe('absent')
    expect(row.slots.morning.state).toBe('absent')
    expect(row.slots.noon.state).toBe('future')
    expect(row.slots.afternoon.state).toBe('future')
  })

  it('handles a lunch gap with separate in/out intervals', () => {
    const row = buildAttendanceSheetRow(person, [
      event({ occurredAt: '2026-12-10T01:00:00.000Z', direction: 'in' }),
      event({ id: 2, occurredAt: '2026-12-10T04:00:00.000Z', direction: 'out' }),
      event({ id: 3, occurredAt: '2026-12-10T05:00:00.000Z', direction: 'in' }),
      event({ id: 4, occurredAt: '2026-12-10T09:00:00.000Z', direction: 'out' }),
    ], '2026-12-10', new Date('2026-12-10T12:00:00.000Z'))

    expect(row.slots.morning).toMatchObject({ state: 'present', time: '09:00' })
    expect(row.slots.noon).toMatchObject({ state: 'present', time: '12:00' })
    expect(row.slots.afternoon).toMatchObject({ state: 'present', time: '17:00' })
  })


  it('does not mark people absent before the configured work start', () => {
    const row = buildAttendanceSheetRow(person, [], '2026-12-10', new Date('2026-12-10T00:15:00.000Z'), 9 * 60)

    expect(row.arrived).toBe(false)
    expect(row.state).toBe('pending')
    expect(row.slots.morning.state).toBe('pending')
    expect(row.slots.noon.state).toBe('future')
    expect(row.slots.afternoon.state).toBe('future')
  })

  it('marks people absent once the work start has passed', () => {
    const row = buildAttendanceSheetRow(person, [], '2026-12-10', new Date('2026-12-10T01:05:00.000Z'), 9 * 60)

    expect(row.state).toBe('absent')
    expect(row.slots.morning.state).toBe('absent')
  })

  it('uses an earlier custom work start when configured', () => {
    const row = buildAttendanceSheetRow(person, [], '2026-12-10', new Date('2026-12-10T00:15:00.000Z'), 8 * 60)

    expect(row.state).toBe('absent')
    expect(row.slots.morning.state).toBe('absent')
  })

  it('treats a past missing-out as present through the end of the day', () => {
    const row = buildAttendanceSheetRow(person, [
      event({ occurredAt: '2026-12-10T01:00:00.000Z', direction: 'in' }),
    ], '2026-12-10', new Date('2026-12-11T02:00:00.000Z'))

    expect(row.state).toBe('missing-out')
    expect(row.slots.morning.state).toBe('present')
    expect(row.slots.noon.state).toBe('present')
    expect(row.slots.afternoon.state).toBe('present')
  })

  it('counts an out-only punch in the slot where it happened', () => {
    const row = buildAttendanceSheetRow(person, [
      event({ occurredAt: '2026-12-10T10:00:00.000Z', direction: 'out' }),
    ], '2026-12-10', new Date('2026-12-10T12:00:00.000Z'))

    expect(row.slots.morning.state).toBe('absent')
    expect(row.slots.noon.state).toBe('absent')
    expect(row.slots.afternoon.state).toBe('present')
    expect(row.slots.afternoon.time).toBe('18:00')
  })
})

describe('custom attendance slot configuration', () => {
  const person = { id: 1, uid: 'U1', name: '张三', department: '研发部' }

  it('validates and normalizes custom slots', () => {
    const result = validateAttendanceSlots([
      { label: '下午班', startMinute: 13 * 60, endMinute: 18 * 60, key: 'pm' },
      { label: '上午班', startMinute: 8 * 60, endMinute: 12 * 60, key: 'am' },
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.slots.map(slot => slot.key)).toEqual(['am', 'pm'])
    expect(attendanceSlotTime(result.slots[0]!.startMinute)).toBe('08:00')
    expect(attendanceSlotTime(24 * 60)).toBe('24:00')
  })

  it('rejects overlapping, malformed or empty slots', () => {
    expect(validateAttendanceSlots([]).ok).toBe(false)
    expect(validateAttendanceSlots('bad').ok).toBe(false)
    expect(validateAttendanceSlots([
      { label: 'A', startMinute: 9 * 60, endMinute: 12 * 60 },
      { label: 'B', startMinute: 11 * 60, endMinute: 13 * 60 },
    ]).ok).toBe(false)
    expect(validateAttendanceSlots([
      { label: '空', startMinute: null, endMinute: 12 * 60 },
    ]).ok).toBe(false)
  })

  it('finds the slot window for a point in time', () => {
    const slots = [
      { key: 'morning', label: '上午', startMinute: 8 * 60, endMinute: 12 * 60 },
      { key: 'afternoon', label: '下午', startMinute: 14 * 60, endMinute: 18 * 60 },
    ]
    const morning = attendanceSlotAt('2026-12-10T01:00:00.000Z', slots)
    expect(morning?.slot.key).toBe('morning')
    expect(morning?.dayKey).toBe('2026-12-10')
    expect(morning?.start.toISOString()).toBe('2026-12-10T00:00:00.000Z')
    expect(morning?.end.toISOString()).toBe('2026-12-10T04:00:00.000Z')
    expect(attendanceSlotAt('2026-12-10T05:00:00.000Z', slots)).toBeNull()
  })

  it('evaluates attendance against the configured custom slots', () => {
    const slots = [
      { key: 'am', label: '上午班', startMinute: 8 * 60, endMinute: 12 * 60 },
      { key: 'pm', label: '下午班', startMinute: 13 * 60, endMinute: 18 * 60 },
    ]
    const row = buildAttendanceSheetRow(person, [
      event({ occurredAt: '2026-12-10T01:00:00.000Z', direction: 'in' }),
      event({ id: 2, occurredAt: '2026-12-10T09:00:00.000Z', direction: 'out' }),
    ], '2026-12-10', new Date('2026-12-10T12:00:00.000Z'), 9 * 60, slots)

    expect(Object.keys(row.slots)).toEqual(['am', 'pm'])
    expect(row.slots.am).toMatchObject({ state: 'present', time: '09:00' })
    expect(row.slots.pm).toMatchObject({ state: 'present', time: '17:00' })
  })
})
