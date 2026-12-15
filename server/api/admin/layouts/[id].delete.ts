import { eq } from 'drizzle-orm'
import { loadLayoutRow } from './index.get'

/**
 * DELETE /api/admin/layouts/[id]
 *
 * 画布只是展示态，不承载规则真相（连线由 automation_rules 推导，设计 §8.4），
 * 所以这里直接物理删除；layout_versions 由外键 ON DELETE CASCADE 一并清理。
 * 规则/设备不受影响。
 */
export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const id = requireIntParam(event, 'id')

  const layout = await loadLayoutRow(id)
  if (!layout) {
    throw createError({ statusCode: 404, message: '画布不存在' })
  }

  await db.delete(tables.layouts).where(eq(tables.layouts.id, id))

  log.info('admin.layout.deleted', {
    by: admin.dbId,
    layoutId: id,
    name: layout.name,
  })

  event.context.audit = { meta: { name: layout.name } }

  return { ok: true }
})
