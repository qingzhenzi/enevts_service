
export type AttendanceDirection = 'in' | 'out' | 'unknown'
export type AttendanceState = 'inside' | 'left' | 'missing-out' | 'unknown'

export interface AttendancePerson {
  id: number
  uid: string
  name: string
  department: string | null
}

export interface AttendanceDeviceRef {
  id: number
  name: string
  publicId: string
}

export interface AttendanceEventRow {
  id: number
  occurredAt: Date | string
  direction: string | null
  personId: number
  personUid: string
  personName: string
  personDepartment: string | null
  deviceId: number
  deviceName: string
  devicePublicId: string
  clientEventId: string | null
  sourceIp: string | null
  meta: Record<string, unknown> | null
}

export interface AttendancePunch {
  id: number
  at: Date
  direction: AttendanceDirection
  device: AttendanceDeviceRef
  clientEventId: string | null
  sourceIp: string | null
  meta: Record<string, unknown> | null
}

export interface AttendanceSession {
  key: string
  date: string
  person: AttendancePerson
  firstAt: Date
  lastAt: Date
  firstIn: Date | null
  lastOut: Date | null
  count: number
  inCount: number
  outCount: number
  unknownCount: number
  lastDirection: AttendanceDirection
  devices: AttendanceDeviceRef[]
  punches: AttendancePunch[]
  state: AttendanceState
  inside: boolean
  spanSeconds: number
  workSeconds: number | null
}

export interface TrendPoint {
  date: string
  persons: number
  events: number
  inCount: number
  outCount: number
}

export interface MatrixCell {
  count: number
  inCount: number
  outCount: number
  firstAtTime: string
  lastAtTime: string
  firstInTime: string | null
  lastOutTime: string | null
  lastDirection: AttendanceDirection
  state: AttendanceState
  inside: boolean
}

export interface MatrixPerson {
  id: number
  uid: string
  name: string
  department: string | null
  presenceDays: number
  arrivalDays: number
  totalEvents: number
  lastAt: string | null
  cells: Array<MatrixCell | null>
}

export interface AttendanceMatrix {
  days: string[]
  people: MatrixPerson[]
  totalPeople: number
  truncatedPeople: number
}


const SHANGHAI_OFFSET_MS = 8 * 3_600_000

/** 东八区日期键 YYYY-MM-DD（上海无夏令时，固定偏移即可） */
function shanghaiDayKey(date: Date) {
  return new Date(date.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10)
}

/** 统一输出 ISO 8601（UTC） */
function toIso(value: Date | string | number | null | undefined) {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

const SHANGHAI_TIME = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

const SHANGHAI_DATE = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

/** 东八区的 HH:mm，用于热力图/明细这类需要大量重复展示的短时间 */
export function shanghaiTime(value: Date | string) {
  return SHANGHAI_TIME.format(value instanceof Date ? value : new Date(value))
}

/** 东八区的完整时间，调试导出时使用 */
export function shanghaiDateTime(value: Date | string) {
  return SHANGHAI_DATE.format(value instanceof Date ? value : new Date(value))
}

/** 生成从 fromKey 开始的连续日期键；按 UTC 累加，避免夏令时影响 */
export function attendanceDateKeys(fromKey: string, count: number) {
  const start = new Date(`${fromKey}T00:00:00Z`)
  return Array.from({ length: Math.max(0, count) }, (_, index) => {
    return new Date(start.getTime() + index * 86_400_000).toISOString().slice(0, 10)
  })
}

function asDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value)
}

function directionOf(value: string | null | undefined): AttendanceDirection {
  return value === 'in' || value === 'out' ? value : 'unknown'
}

export interface GroupOptions {
  /** 明细展开时需要原始打卡；分析接口可以关掉以减小内存和响应体 */
  includePunches?: boolean
}

/**
 * 把原始打卡按「人员 + 东八区日期」聚合成一次出勤会话。
 *
 * - firstIn / lastOut 用于展示进入、离开时间
 * - workSeconds 是首次进入到最后一次离开的跨度（不是精确工时）
 * - state 区分在场、已离开、未签退、记录不全
 */
export function groupAttendanceSessions(
  rows: AttendanceEventRow[],
  todayKey: string,
  options: GroupOptions = {},
): AttendanceSession[] {
  const includePunches = options.includePunches !== false
  const sessions = new Map<string, AttendanceSession>()

  for (const row of rows) {
    const at = asDate(row.occurredAt)
    if (Number.isNaN(at.getTime())) continue

    const date = shanghaiDayKey(at)
    const key = `${row.personId}:${date}`
    const direction = directionOf(row.direction)

    let session = sessions.get(key)
    if (!session) {
      session = {
        key,
        date,
        person: {
          id: row.personId,
          uid: row.personUid,
          name: row.personName,
          department: row.personDepartment ?? null,
        },
        firstAt: at,
        lastAt: at,
        firstIn: null,
        lastOut: null,
        count: 0,
        inCount: 0,
        outCount: 0,
        unknownCount: 0,
        lastDirection: direction,
        devices: [],
        punches: [],
        state: 'unknown',
        inside: false,
        spanSeconds: 0,
        workSeconds: null,
      }
      sessions.set(key, session)
    }

    session.count += 1
    if (direction === 'in') {
      session.inCount += 1
      if (!session.firstIn || at < session.firstIn) session.firstIn = at
    } else if (direction === 'out') {
      session.outCount += 1
      if (!session.lastOut || at > session.lastOut) session.lastOut = at
    } else {
      session.unknownCount += 1
    }

    if (at < session.firstAt) session.firstAt = at
    if (at >= session.lastAt) {
      session.lastAt = at
      session.lastDirection = direction
    }

    if (!session.devices.some(device => device.id === row.deviceId)) {
      session.devices.push({
        id: row.deviceId,
        name: row.deviceName,
        publicId: row.devicePublicId,
      })
    }

    if (includePunches) {
      session.punches.push({
        id: row.id,
        at,
        direction,
        device: {
          id: row.deviceId,
          name: row.deviceName,
          publicId: row.devicePublicId,
        },
        clientEventId: row.clientEventId ?? null,
        sourceIp: row.sourceIp ?? null,
        meta: row.meta ?? null,
      })
    }
  }

  for (const session of sessions.values()) {
    if (session.date === todayKey) {
      session.state = session.lastDirection === 'in'
        ? 'inside'
        : session.lastDirection === 'out' ? 'left' : 'unknown'
    } else {
      session.state = session.lastDirection === 'in'
        ? 'missing-out'
        : session.lastDirection === 'out' ? 'left' : 'unknown'
    }
    session.inside = session.state === 'inside'
    session.spanSeconds = Math.max(0, Math.round((session.lastAt.getTime() - session.firstAt.getTime()) / 1000))
    session.workSeconds = session.firstIn && session.lastOut && session.lastOut > session.firstIn
      ? Math.round((session.lastOut.getTime() - session.firstIn.getTime()) / 1000)
      : null
    session.punches.sort((a, b) => a.at.getTime() - b.at.getTime() || a.id - b.id)
  }

  return [...sessions.values()].sort((a, b) => {
    return b.date.localeCompare(a.date) || b.lastAt.getTime() - a.lastAt.getTime()
  })
}

export function serializeAttendanceSession(session: AttendanceSession) {
  return {
    key: session.key,
    date: session.date,
    person: session.person,
    firstAt: toIso(session.firstAt),
    lastAt: toIso(session.lastAt),
    firstIn: toIso(session.firstIn),
    lastOut: toIso(session.lastOut),
    firstAtTime: shanghaiTime(session.firstAt),
    lastAtTime: shanghaiTime(session.lastAt),
    firstInTime: session.firstIn ? shanghaiTime(session.firstIn) : null,
    lastOutTime: session.lastOut ? shanghaiTime(session.lastOut) : null,
    count: session.count,
    inCount: session.inCount,
    outCount: session.outCount,
    unknownCount: session.unknownCount,
    lastDirection: session.lastDirection,
    state: session.state,
    inside: session.inside,
    spanSeconds: session.spanSeconds,
    workSeconds: session.workSeconds,
    devices: session.devices,
    punches: session.punches.map(punch => ({
      id: punch.id,
      occurredAt: toIso(punch.at),
      time: shanghaiTime(punch.at),
      direction: punch.direction,
      device: punch.device,
      clientEventId: punch.clientEventId,
      sourceIp: punch.sourceIp,
      meta: punch.meta,
    })),
  }
}

/** 连续日期上的到访人数和进/出次数；没有事件的日期也会补零 */
export function buildAttendanceTrend(days: string[], sessions: AttendanceSession[]): TrendPoint[] {
  const byDay = new Map<string, TrendPoint & { personIds: Set<number> }>()
  for (const date of days) {
    byDay.set(date, { date, persons: 0, events: 0, inCount: 0, outCount: 0, personIds: new Set() })
  }

  for (const session of sessions) {
    const point = byDay.get(session.date)
    if (!point) continue
    point.personIds.add(session.person.id)
    point.events += session.count
    point.inCount += session.inCount
    point.outCount += session.outCount
  }

  return days.map((date) => {
    const point = byDay.get(date)!
    return {
      date,
      persons: point.personIds.size,
      events: point.events,
      inCount: point.inCount,
      outCount: point.outCount,
    }
  })
}

/** 人员 × 日期矩阵，按最近活跃排序；最多返回 maxPeople 行 */
export function buildAttendanceMatrix(
  sessions: AttendanceSession[],
  days: string[],
  maxPeople = 80,
): AttendanceMatrix {
  const dayIndex = new Map(days.map((date, index) => [date, index]))
  const people = new Map<number, {
    person: AttendancePerson
    cells: Array<MatrixCell | null>
    presenceDays: number
    arrivalDays: number
    totalEvents: number
    lastAt: Date
  }>()

  for (const session of sessions) {
    const index = dayIndex.get(session.date)
    if (index === undefined) continue

    let entry = people.get(session.person.id)
    if (!entry) {
      entry = {
        person: session.person,
        cells: Array.from({ length: days.length }, () => null),
        presenceDays: 0,
        arrivalDays: 0,
        totalEvents: 0,
        lastAt: session.lastAt,
      }
      people.set(session.person.id, entry)
    }

    entry.cells[index] = {
      count: session.count,
      inCount: session.inCount,
      outCount: session.outCount,
      firstAtTime: shanghaiTime(session.firstAt),
      lastAtTime: shanghaiTime(session.lastAt),
      firstInTime: session.firstIn ? shanghaiTime(session.firstIn) : null,
      lastOutTime: session.lastOut ? shanghaiTime(session.lastOut) : null,
      lastDirection: session.lastDirection,
      state: session.state,
      inside: session.inside,
    }
    entry.presenceDays += 1
    if (session.inCount > 0) entry.arrivalDays += 1
    entry.totalEvents += session.count
    if (session.lastAt > entry.lastAt) entry.lastAt = session.lastAt
  }

  const sorted = [...people.values()].sort((a, b) => b.lastAt.getTime() - a.lastAt.getTime())
  const visible = sorted.slice(0, Math.max(0, maxPeople))

  return {
    days,
    totalPeople: sorted.length,
    truncatedPeople: Math.max(0, sorted.length - visible.length),
    people: visible.map(entry => ({
      id: entry.person.id,
      uid: entry.person.uid,
      name: entry.person.name,
      department: entry.person.department,
      presenceDays: entry.presenceDays,
      arrivalDays: entry.arrivalDays,
      totalEvents: entry.totalEvents,
      lastAt: toIso(entry.lastAt),
      cells: entry.cells,
    })),
  }
}

/* ---------- 按日期 + 上午/中午/下午的考勤表 ---------- */

export const ATTENDANCE_SLOTS = [
  { key: 'morning', label: '上午', startMinute: 0, endMinute: 12 * 60 },
  { key: 'noon', label: '中午', startMinute: 12 * 60, endMinute: 14 * 60 },
  { key: 'afternoon', label: '下午', startMinute: 14 * 60, endMinute: 24 * 60 },
] as const

export type AttendanceSlotKey = typeof ATTENDANCE_SLOTS[number]['key']

export type AttendanceSheetState = AttendanceState | 'absent' | 'pending'

export interface AttendanceSlotCell {
  state: 'present' | 'absent' | 'future' | 'pending'
  /** 该时段内最早一条打卡的 HH:mm；靠连续在场覆盖而没有打卡点时为 null */
  time: string | null
  count: number
}

export interface AttendanceSheetRow {
  person: AttendancePerson
  arrived: boolean
  state: AttendanceSheetState
  count: number
  firstAtTime: string | null
  lastAtTime: string | null
  firstInTime: string | null
  lastOutTime: string | null
  slots: Record<AttendanceSlotKey, AttendanceSlotCell>
}

/**
 * 把一个人当天的打卡压成「在场区间」，再判断上午/中午/下午是否到场。
 *
 * 只看打卡点会漏掉「09:00 进、18:00 出」这种跨时段在场，所以这里按
 * 进入/离开配对出区间；没有签退的历史日期按到当天结束处理（状态会标未签退），
 * 今天没有签退则按到现在为止处理。
 */
export function buildAttendanceSheetRow(
  person: AttendancePerson,
  events: AttendanceEventRow[],
  dateKey: string,
  now: Date = new Date(),
  workStartMinute = 9 * 60,
): AttendanceSheetRow {
  const dayStart = new Date(`${dateKey}T00:00:00+08:00`).getTime()
  const dayEnd = dayStart + 86_400_000
  const nowMs = now.getTime()
  const isToday = shanghaiDayKey(now) === dateKey
  const safeWorkStart = Math.min(1439, Math.max(0, Math.round(workStartMinute)))
  const expectedStart: Record<AttendanceSlotKey, number> = {
    morning: safeWorkStart,
    noon: 12 * 60,
    afternoon: 14 * 60,
  }

  const punches = events
    .map(row => ({
      at: asDate(row.occurredAt),
      direction: directionOf(row.direction),
    }))
    .filter(punch => !Number.isNaN(punch.at.getTime()))
    .sort((a, b) => a.at.getTime() - b.at.getTime())

  const intervals: Array<[number, number]> = []
  let openIn: number | null = null
  let firstAt: number | null = null
  let lastAt: number | null = null
  let firstIn: number | null = null
  let lastOut: number | null = null
  let lastDirection: AttendanceDirection = 'unknown'

  for (const punch of punches) {
    const at = punch.at.getTime()
    if (firstAt === null || at < firstAt) firstAt = at
    if (lastAt === null || at >= lastAt) {
      lastAt = at
      lastDirection = punch.direction
    }

    if (punch.direction === 'in') {
      if (firstIn === null || at < firstIn) firstIn = at
      if (openIn === null) openIn = at
    } else if (punch.direction === 'out') {
      if (lastOut === null || at > lastOut) lastOut = at
      if (openIn !== null) {
        intervals.push([openIn, at > openIn ? at : openIn])
        openIn = null
      } else {
        // 只有离开、没有进入：至少把这个打卡点算作在场
        intervals.push([at, at])
      }
    } else if (openIn === null) {
      intervals.push([at, at])
    }
  }

  if (openIn !== null) {
    const end = isToday ? Math.min(nowMs, dayEnd) : dayEnd
    intervals.push([openIn, Math.max(openIn, end)])
  }

  const slots = {} as Record<AttendanceSlotKey, AttendanceSlotCell>
  for (const slot of ATTENDANCE_SLOTS) {
    const slotStart = dayStart + slot.startMinute * 60_000
    const slotEnd = dayStart + slot.endMinute * 60_000
    const expectedAt = dayStart + expectedStart[slot.key] * 60_000
    const future = slotStart > nowMs
    const pending = isToday && !future && nowMs < expectedAt
    const inSlot = punches.filter(punch => {
      const at = punch.at.getTime()
      return at >= slotStart && at < slotEnd
    })
    const covered = intervals.some(([start, end]) => {
      return (start < slotEnd && end > slotStart) || (start >= slotStart && start < slotEnd)
    })
    const present = inSlot.length > 0 || covered

    slots[slot.key] = {
      state: present ? 'present' : future ? 'future' : pending ? 'pending' : 'absent',
      time: inSlot.length > 0 ? shanghaiTime(inSlot[0]!.at) : null,
      count: inSlot.length,
    }
  }

  const arrived = punches.length > 0
  let state: AttendanceSheetState = 'absent'
  if (arrived) {
    if (lastDirection === 'in') state = isToday ? 'inside' : 'missing-out'
    else if (lastDirection === 'out') state = 'left'
    else state = 'unknown'
  } else if (isToday && nowMs < dayStart + safeWorkStart * 60_000) {
    state = 'pending'
  }

  return {
    person,
    arrived,
    state,
    count: punches.length,
    firstAtTime: firstAt === null ? null : shanghaiTime(new Date(firstAt)),
    lastAtTime: lastAt === null ? null : shanghaiTime(new Date(lastAt)),
    firstInTime: firstIn === null ? null : shanghaiTime(new Date(firstIn)),
    lastOutTime: lastOut === null ? null : shanghaiTime(new Date(lastOut)),
    slots,
  }
}
