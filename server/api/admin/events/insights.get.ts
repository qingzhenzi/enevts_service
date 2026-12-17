import {
  ATTENDANCE_EVENT_LIMIT,
  attendanceDateKeys,
  buildAttendanceMatrix,
  buildAttendanceTrend,
  groupAttendanceSessions,
  queryAttendanceEvents,
  shanghaiTime,
} from '../../../utils/attendance'
import { shanghaiDayKey, shanghaiDayStart, toIso } from '../../../utils/datetime'
import { findPersonByUid } from '../../../utils/person'
import { getAppSettings } from '../../../utils/settings'

const MAX_DAYS = 92

function shiftDayKey(dayKey: string, delta: number) {
  return new Date(new Date(`${dayKey}T00:00:00Z`).getTime() + delta * 86_400_000)
    .toISOString()
    .slice(0, 10)
}

function optionalId(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const id = Number(value)
  if (!Number.isInteger(id) || id <= 0) {
    throw createError({ statusCode: 400, message: `${field} 无效` })
  }
  return id
}

function windowMeta(days: number, now: Date, todayKey: string) {
  const windowStartKey = shiftDayKey(todayKey, -(days - 1))
  return {
    windowStartKey,
    days: attendanceDateKeys(windowStartKey, days),
    from: shanghaiDayStart(windowStartKey),
    to: now,
  }
}

/** 人员 uid 不存在时返回全零结构，保持页面可用 */
function emptyInsights(days: number, now: Date, todayKey: string, monthStartKey: string, exitEnabled: boolean) {
  const yesterdayKey = shiftDayKey(todayKey, -1)
  const window = windowMeta(days, now, todayKey)
  return {
    generatedAt: toIso(now),
    attendanceExitEnabled: exitEnabled,
    window: {
      days,
      from: toIso(window.from),
      to: toIso(window.to),
    },
    today: {
      date: todayKey,
      uniquePersons: 0,
      events: 0,
      inCount: 0,
      outCount: 0,
      inside: 0,
      left: 0,
      people: [],
    },
    yesterday: {
      date: yesterdayKey,
      uniquePersons: 0,
      events: 0,
      inCount: 0,
      outCount: 0,
    },
    month: {
      key: monthStartKey.slice(0, 7),
      from: toIso(shanghaiDayStart(monthStartKey)),
      uniquePersons: 0,
      events: 0,
      activeDays: 0,
      inCount: 0,
      outCount: 0,
    },
    totals: {
      uniquePersons: 0,
      events: 0,
      activeDays: 0,
    },
    trend: window.days.map(date => ({ date, persons: 0, events: 0, inCount: 0, outCount: 0 })),
    matrix: {
      days: window.days,
      people: [],
      totalPeople: 0,
      truncatedPeople: 0,
    },
    partial: false,
  }
}

export default defineEventHandler(async (event) => {
  await requireAdmin(event)

  const query = getQuery(event)
  const settings = await getAppSettings()
  const deviceId = optionalId(query.deviceId, 'deviceId')
  let personId = optionalId(query.personId, 'personId')

  const daysRaw = Number(query.days)
  const days = Number.isInteger(daysRaw)
    ? Math.min(MAX_DAYS, Math.max(1, daysRaw))
    : 30

  const now = new Date()
  const todayKey = shanghaiDayKey(now)
  const yesterdayKey = shiftDayKey(todayKey, -1)
  const monthStartKey = `${todayKey.slice(0, 7)}-01`
  const window = windowMeta(days, now, todayKey)

  const personUid = String(query.personUid ?? '').trim()
  if (personUid && !personId) {
    const person = await findPersonByUid(personUid)
    if (!person) return emptyInsights(days, now, todayKey, monthStartKey, settings.attendanceExitEnabled)
    personId = person.id
  }

  // 本月分析可能比趋势窗口更早，昨日也可能在 1 号时落到上月
  const fetchFrom = new Date(Math.min(
    shanghaiDayStart(window.windowStartKey).getTime(),
    shanghaiDayStart(monthStartKey).getTime(),
    shanghaiDayStart(yesterdayKey).getTime(),
  ))

  const rows = await queryAttendanceEvents({
    from: fetchFrom,
    to: now,
    deviceId,
    personId,
    limit: ATTENDANCE_EVENT_LIMIT,
    includeMeta: false,
  })

  const sessions = groupAttendanceSessions(rows, todayKey, { includePunches: false })
  const todaySessions = sessions.filter(session => session.date === todayKey)
  const yesterdaySessions = sessions.filter(session => session.date === yesterdayKey)
  const monthSessions = sessions.filter(session => session.date >= monthStartKey && session.date <= todayKey)

  const todayPeople = todaySessions
    .map(session => ({
      id: session.person.id,
      uid: session.person.uid,
      name: session.person.name,
      department: session.person.department,
      firstAt: toIso(session.firstAt),
      lastAt: toIso(session.lastAt),
      firstAtTime: shanghaiTime(session.firstAt),
      lastAtTime: shanghaiTime(session.lastAt),
      firstIn: toIso(session.firstIn),
      lastOut: toIso(session.lastOut),
      firstInTime: session.firstIn ? shanghaiTime(session.firstIn) : null,
      lastOutTime: session.lastOut ? shanghaiTime(session.lastOut) : null,
      count: session.count,
      inCount: session.inCount,
      outCount: session.outCount,
      state: session.state,
      inside: session.inside,
    }))
    .sort((a, b) => {
      return Number(b.inside) - Number(a.inside)
        || String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? ''))
    })

  const todayIn = todaySessions.reduce((total, session) => total + session.inCount, 0)
  const todayOut = todaySessions.reduce((total, session) => total + session.outCount, 0)
  const todayEvents = todaySessions.reduce((total, session) => total + session.count, 0)
  const yesterdayIn = yesterdaySessions.reduce((total, session) => total + session.inCount, 0)
  const yesterdayOut = yesterdaySessions.reduce((total, session) => total + session.outCount, 0)
  const yesterdayEvents = yesterdaySessions.reduce((total, session) => total + session.count, 0)

  const monthIn = monthSessions.reduce((total, session) => total + session.inCount, 0)
  const monthOut = monthSessions.reduce((total, session) => total + session.outCount, 0)
  const monthEvents = monthSessions.reduce((total, session) => total + session.count, 0)

  const windowDays = window.days
  const trend = buildAttendanceTrend(windowDays, sessions)
  const matrix = buildAttendanceMatrix(sessions, windowDays, 80)

  return {
    generatedAt: toIso(now),
    attendanceExitEnabled: settings.attendanceExitEnabled,
    window: {
      days,
      from: toIso(window.from),
      to: toIso(window.to),
    },
    today: {
      date: todayKey,
      uniquePersons: todaySessions.length,
      events: todayEvents,
      inCount: todayIn,
      outCount: todayOut,
      inside: todaySessions.filter(session => session.inside).length,
      left: todaySessions.filter(session => session.state === 'left').length,
      people: todayPeople,
    },
    yesterday: {
      date: yesterdayKey,
      uniquePersons: yesterdaySessions.length,
      events: yesterdayEvents,
      inCount: yesterdayIn,
      outCount: yesterdayOut,
    },
    month: {
      key: todayKey.slice(0, 7),
      from: toIso(shanghaiDayStart(monthStartKey)),
      uniquePersons: new Set(monthSessions.map(session => session.person.id)).size,
      events: monthEvents,
      activeDays: new Set(monthSessions.map(session => session.date)).size,
      inCount: monthIn,
      outCount: monthOut,
    },
    totals: {
      uniquePersons: new Set(sessions.map(session => session.person.id)).size,
      events: sessions.reduce((total, session) => total + session.count, 0),
      activeDays: new Set(sessions.map(session => session.date)).size,
    },
    trend,
    matrix,
    partial: rows.length >= ATTENDANCE_EVENT_LIMIT,
  }
})
