import { and, asc, eq, inArray } from 'drizzle-orm'
import {
  ATTENDANCE_EVENT_LIMIT,
  attendanceSlotTime,
  buildAttendanceSheetRow,
  queryAttendanceEvents,
  type AttendanceEventRow,
} from '../../../utils/attendance'
import { serializePersonMark } from '../../../utils/attendance-marks'
import { getAppSettings } from '../../../utils/settings'
import { shanghaiDayKey, shanghaiDayStart, toIso } from '../../../utils/datetime'

const MAX_PERSONS = 1000

function optionalId(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const id = Number(value)
  if (!Number.isInteger(id) || id <= 0) {
    throw createError({ statusCode: 400, message: `${field} 无效` })
  }
  return id
}

function parseWorkStart(value: unknown) {
  const text = String(value ?? '').trim() || '09:00'
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text)
  if (!match) {
    throw createError({ statusCode: 400, message: 'workStart 必须是 HH:mm' })
  }
  return {
    text,
    minute: Number(match[1]) * 60 + Number(match[2]),
  }
}

function parseDateKey(value: unknown) {
  const text = String(value ?? '').trim()
  if (!text) return shanghaiDayKey(new Date())
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw createError({ statusCode: 400, message: 'date 必须是 YYYY-MM-DD' })
  }
  const start = new Date(`${text}T00:00:00+08:00`)
  if (Number.isNaN(start.getTime()) || shanghaiDayKey(start) !== text) {
    throw createError({ statusCode: 400, message: 'date 不是有效日期' })
  }
  return text
}

export default defineEventHandler(async (event) => {
  await requireAdmin(event)

  const query = getQuery(event)
  const dateKey = parseDateKey(query.date)
  const workStart = parseWorkStart(query.workStart)
  const settings = await getAppSettings()
  const slots = settings.attendanceSlots
  const deviceId = optionalId(query.deviceId, 'deviceId')
  const personId = optionalId(query.personId, 'personId')
  const department = String(query.department ?? '').trim()

  const now = new Date()
  const dayStart = shanghaiDayStart(dateKey)
  const dayEnd = new Date(dayStart.getTime() + 86_400_000 - 1)

  const personConditions: any[] = [eq(tables.persons.status, 'active')]
  if (department) personConditions.push(eq(tables.persons.department, department))
  if (personId) personConditions.push(eq(tables.persons.id, personId))

  const personRows = await db
    .select({
      id: tables.persons.id,
      uid: tables.persons.uid,
      name: tables.persons.name,
      department: tables.persons.department,
    })
    .from(tables.persons)
    .where(and(...personConditions))
    .orderBy(asc(tables.persons.department), asc(tables.persons.name))
    .limit(MAX_PERSONS)

  const departmentRows = await db
    .select({ department: tables.persons.department })
    .from(tables.persons)
    .where(eq(tables.persons.status, 'active'))
    .groupBy(tables.persons.department)
    .orderBy(asc(tables.persons.department))

  const departments = departmentRows
    .map((row: any) => row.department)
    .filter((value: unknown): value is string => typeof value === 'string' && value.trim().length > 0)

  const events = await queryAttendanceEvents({
    from: dayStart,
    to: dayEnd,
    deviceId,
    personId,
    limit: ATTENDANCE_EVENT_LIMIT,
    includeMeta: false,
  })

  const byPerson = new Map<number, AttendanceEventRow[]>()
  for (const row of events) {
    const list = byPerson.get(row.personId) ?? []
    list.push(row)
    byPerson.set(row.personId, list)
  }

  const rows = personRows.map((person: any) => {
    return buildAttendanceSheetRow(
      {
        id: person.id,
        uid: person.uid,
        name: person.name,
        department: person.department ?? null,
      },
      byPerson.get(person.id) ?? [],
      dateKey,
      now,
      workStart.minute,
      slots,
    )
  })

  // 管理员手动标记（请假等）：与机器记录并存，前端默认显示最新标记（带 ⚠ 警告），机器记录同时可见
  if (personRows.length) {
    const markRows = await db
      .select()
      .from(tables.personMarks)
      .where(and(
        eq(tables.personMarks.dateKey, dateKey),
        inArray(tables.personMarks.personId, personRows.map((person: any) => person.id)),
      ))
    const marksByPerson = new Map<number, any[]>()
    for (const mark of markRows) {
      const list = marksByPerson.get(mark.personId) ?? []
      list.push(mark)
      marksByPerson.set(mark.personId, list)
    }
    for (const row of rows as any[]) {
      const own = marksByPerson.get(row.person.id) ?? []
      const slotMarks: Record<string, ReturnType<typeof serializePersonMark>> = {}
      let dayMark: ReturnType<typeof serializePersonMark> | null = null
      for (const mark of own) {
        const serialized = serializePersonMark(mark)
        if (mark.slotKey) slotMarks[mark.slotKey] = serialized
        else dayMark = serialized
      }
      row.marks = { day: dayMark, slots: slotMarks }
    }
  }

  const perSlot: Record<string, { present: number, absent: number, future: number, pending: number }> = {}
  for (const slot of slots) {
    perSlot[slot.key] = {
      present: rows.filter(row => row.slots[slot.key].state === 'present').length,
      absent: rows.filter(row => row.slots[slot.key].state === 'absent').length,
      future: rows.filter(row => row.slots[slot.key].state === 'future').length,
      pending: rows.filter(row => row.slots[slot.key].state === 'pending').length,
    }
  }

  const dayStartMs = dayStart.getTime()

  return {
    date: dateKey,
    weekday: new Date(`${dateKey}T00:00:00Z`).getUTCDay(),
    generatedAt: toIso(now),
    attendanceExitEnabled: settings.attendanceExitEnabled,
    workStart: workStart.text,
    slots: slots.map(slot => ({
      key: slot.key,
      label: slot.label,
      startMinute: slot.startMinute,
      endMinute: slot.endMinute,
      startTime: attendanceSlotTime(slot.startMinute),
      endTime: attendanceSlotTime(slot.endMinute),
      started: dayStartMs + slot.startMinute * 60_000 <= now.getTime(),
    })),
    summary: {
      totalPersons: rows.length,
      presentPersons: rows.filter(row => row.arrived).length,
      absentPersons: rows.filter(row => row.state === 'absent').length,
      pendingPersons: rows.filter(row => row.state === 'pending').length,
      inside: rows.filter(row => row.state === 'inside').length,
      missingOut: rows.filter(row => row.state === 'missing-out').length,
      perSlot,
    },
    departments,
    rows,
    truncated: personRows.length >= MAX_PERSONS || events.length >= ATTENDANCE_EVENT_LIMIT,
  }
})
