import { desc, eq } from 'drizzle-orm'
import { toIso } from '~~/server/utils/datetime'
import { loadLayoutRow } from '../index.get'

/**
 * GET /api/admin/layouts/[id]/versions
 * 发布历史（只返回画布 UI 需要的轻量字段，不含 doc）。
 */
export default defineEventHandler(async (event) => {
  await requireAdmin(event)
  const id = requireIntParam(event, 'id')

  const layout = await loadLayoutRow(id)
  if (!layout) {
    throw createError({ statusCode: 404, message: '画布不存在' })
  }

  const rows = await db
    .select({
      version: tables.layoutVersions.version,
      publishedAt: tables.layoutVersions.publishedAt,
      publishedBy: tables.layoutVersions.publishedBy,
    })
    .from(tables.layoutVersions)
    .where(eq(tables.layoutVersions.layoutId, id))
    .orderBy(desc(tables.layoutVersions.version))

  return {
    items: rows.map(row => ({
      version: Number(row.version),
      publishedAt: toIso(row.publishedAt) as string,
      publishedBy: row.publishedBy ?? null,
    })),
  }
})
