import { and, eq } from 'drizzle-orm'
import { isAttendanceMarkReason } from '../../../../shared/attendance'
import { serializePersonMark } from '../../../utils/attendance-marks'
import { shanghaiDayKey } from '../../../utils/datetime'
import { getAppSettings } from '../../../utils/settings'

const NOTE_MAX = 200

function parsePersonId(value: unknown): number {
  const id = Number(value)
  if (!Number.isInteger(id) || id <= 0) {
    throw createError({ statusCode: 400, message: 'personId 无效' })
  }
  return id
}

function parseDateKey(value: unknown): string {
  const text = String(value ?? '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw createError({ statusCode: 400, message: 'date 必须是 YYYY-MM-DD' })
  }
  const start = new Date(`${text}T00:00:00+08:00`)
  if (Number.isNaN(start.getTime()) || shanghaiDayKey(start) !== text) {
    throw createError({ statusCode: 400, message: 'date 不是有效日期' })
  }
  return text
}

// 管理员手动标记考勤原因（请假/出差等）。与机器签到记录互不影响、可以并存：
// 标记不会阻挡之后的机器签到，机器记录也不会被标记覆盖（前端同时显示两者，
// 默认以最新手动标记为主显示并带警告标识）。
// slotKey 为空 = 全天；同一人员同一天同一范围只保留一条，重复提交为更新（即最新标记）。
export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const body = await readBody(event)

  const personId = parsePersonId(body?.personId)
  const dateKey = parseDateKey(body?.date)
  const slotKey = String(body?.slotKey ?? '').trim()
  if (!isAttendanceMarkReason(body?.reason)) {
    throw createError({ statusCode: 400, message: 'reason 无效，请从请假/病假/事假/出差/培训/居家办公/其他中选择' })
  }
  const noteText = String(body?.note ?? '').trim()
  if (noteText.length > NOTE_MAX) {
    throw createError({ statusCode: 400, message: `备注不能超过 ${NOTE_MAX} 个字符` })
  }
  const note = noteText || null

  const settings = await getAppSettings()
  const slot = slotKey ? settings.attendanceSlots.find(item => item.key === slotKey) : undefined
  if (slotKey && !slot) {
    throw createError({ statusCode: 422, message: '时段不存在，无法标记' })
  }

  const personRows = await db
    .select({ id: tables.persons.id })
    .from(tables.persons)
    .where(eq(tables.persons.id, personId))
    .limit(1)
  if (!personRows.length) {
    throw createError({ statusCode: 404, message: '人员不存在' })
  }

  const now = new Date()
  const values = {
    personId,
    dateKey,
    slotKey,
    slotLabel: slot?.label ?? null,
    reason: body.reason as string,
    note,
    createdById: admin.dbId,
    createdByName: admin.name || admin.username,
    updatedAt: now,
  }

  const existing = await db
    .select({ id: tables.personMarks.id })
    .from(tables.personMarks)
    .where(and(
      eq(tables.personMarks.personId, personId),
      eq(tables.personMarks.dateKey, dateKey),
      eq(tables.personMarks.slotKey, slotKey),
    ))
    .limit(1)

  let row: typeof tables.personMarks.$inferSelect
  let created: boolean
  if (existing.length) {
    const updated = await db
      .update(tables.personMarks)
      .set(values)
      .where(eq(tables.personMarks.id, existing[0].id))
      .returning()
    row = updated[0]
    created = false
  } else {
    const inserted = await db
      .insert(tables.personMarks)
      .values({ ...values, createdAt: now })
      .returning()
    row = inserted[0]
    created = true
  }

  return { mark: serializePersonMark(row), created }
})
