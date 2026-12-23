import { eq } from 'drizzle-orm'

// 删除管理员手动标记的考勤原因（恢复为未标记状态）。
export default defineEventHandler(async (event) => {
  await requireAdmin(event)

  const id = Number(getRouterParam(event, 'id'))
  if (!Number.isInteger(id) || id <= 0) {
    throw createError({ statusCode: 400, message: '标记 ID 无效' })
  }

  const deleted = await db
    .delete(tables.personMarks)
    .where(eq(tables.personMarks.id, id))
    .returning({ id: tables.personMarks.id })

  if (!deleted.length) {
    throw createError({ statusCode: 404, message: '标记不存在' })
  }

  return { ok: true }
})
