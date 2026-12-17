import {
  ATTENDANCE_EVENT_LIMIT,
  groupAttendanceSessions,
  queryAttendanceEvents,
  serializeAttendanceSession,
} from '../../../utils/attendance'
import { shanghaiDayKey } from '../../../utils/datetime'
import { getAppSettings } from '../../../utils/settings'
import { findPersonByUid } from '../../../utils/person'

const MAX_RANGE_DAYS = 92

function optionalId(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const id = Number(value)
  if (!Number.isInteger(id) || id <= 0) {
    throw createError({ statusCode: 400, message: `${field} 无效` })
  }
  return id
}

function emptyResult(from: Date, to: Date, limit: number, offset: number) {
  return {
    items: [],
    total: 0,
    limit,
    offset,
    from: from.toISOString(),
    to: to.toISOString(),
    partial: false,
  }
}

export default defineEventHandler(async (event) => {
  await requireAdmin(event)

  const query = getQuery(event)
  const now = new Date()
  const to = query.to ? parseUtcDate(query.to, 'to') : now
  const from = query.from
    ? parseUtcDate(query.from, 'from')
    : new Date(to.getTime() - 7 * 86_400_000)

  if (from.getTime() > to.getTime()) {
    throw createError({ statusCode: 400, message: 'from 不能晚于 to' })
  }
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * 86_400_000) {
    throw createError({ statusCode: 400, message: `时间范围不能超过 ${MAX_RANGE_DAYS} 天` })
  }

  const deviceId = optionalId(query.deviceId, 'deviceId')
  let personId = optionalId(query.personId, 'personId')

  const { limit, offset } = parsePagination(event, 30, 100)

  const personUid = String(query.personUid ?? '').trim()
  if (personUid && !personId) {
    const person = await findPersonByUid(personUid)
    if (!person) return emptyResult(from, to, limit, offset)
    personId = person.id
  }

  const directionParam = String(query.direction ?? '').trim()
  let direction: 'in' | 'out' | undefined
  if (directionParam) {
    const normalized = normalizeCheckinDirection(directionParam)
    if (normalized === undefined) {
      throw createError({ statusCode: 400, message: 'direction 只能是 in 或 out' })
    }
    if (normalized) direction = normalized
  }

  const settings = await getAppSettings()
  const rows = await queryAttendanceEvents({
    from,
    to,
    deviceId,
    personId,
    direction,
    limit: ATTENDANCE_EVENT_LIMIT,
    includeMeta: true,
  })

  const sessions = groupAttendanceSessions(rows, shanghaiDayKey(now))
  const items = sessions
    .slice(offset, offset + limit)
    .map(serializeAttendanceSession)

  return {
    attendanceExitEnabled: settings.attendanceExitEnabled,
    items,
    total: sessions.length,
    limit,
    offset,
    from: from.toISOString(),
    to: to.toISOString(),
    partial: rows.length >= ATTENDANCE_EVENT_LIMIT,
  }
})
