import { desc, eq } from 'drizzle-orm'
import { serializePersonMark } from '../../../../utils/attendance-marks'

// 人员的手动考勤标记历史（请假/出差等管理员标记），按日期倒序。
export default defineEventHandler(async (event) => {
  await requireAdmin(event)

  const id = Number(getRouterParam(event, 'id'))
  if (!Number.isInteger(id) || id <= 0) {
    throw createError({ statusCode: 400, message: '人员 ID 无效' })
  }

  const personRows = await db
    .select({ id: tables.persons.id, name: tables.persons.name })
    .from(tables.persons)
    .where(eq(tables.persons.id, id))
    .limit(1)
  if (!personRows.length) {
    throw createError({ statusCode: 404, message: '人员不存在' })
  }

  const marks = await db
    .select()
    .from(tables.personMarks)
    .where(eq(tables.personMarks.personId, id))
    .orderBy(desc(tables.personMarks.dateKey), desc(tables.personMarks.id))

  return {
    person: personRows[0],
    marks: marks.map(serializePersonMark),
  }
})
