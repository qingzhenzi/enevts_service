import { and, eq } from 'drizzle-orm'
import type { LayoutDoc } from '~~/shared/layout'
import { validateLayoutDoc } from '~~/server/utils/layout'
import {
  loadLayoutRow,
  throwLayoutInvalid,
  throwLayoutVersionConflict,
  toLayoutRecord,
} from '../index.get'
import { parseLayoutVersion } from '../index.post'

/**
 * POST /api/admin/layouts/[id]/rollback
 *
 * 把 layout_versions 里的历史 doc 写回 layouts.doc：
 * version+1、status=draft（回滚后的内容需要重新发布才生效）。
 * 回滚本身不再生成快照；历史快照只追加不改写。
 */
export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const id = requireIntParam(event, 'id')
  const body = await readObjectBody(event)

  const version = parseLayoutVersion(body.version)

  const layout = await loadLayoutRow(id)
  if (!layout) {
    throw createError({ statusCode: 404, message: '画布不存在' })
  }

  const snapshots = await db
    .select()
    .from(tables.layoutVersions)
    .where(and(
      eq(tables.layoutVersions.layoutId, id),
      eq(tables.layoutVersions.version, version),
    ))
    .limit(1)

  const snapshot = snapshots[0]
  if (!snapshot) {
    throw createError({
      statusCode: 404,
      message: `版本 v${version} 不存在`,
      data: { code: 'layout_version_not_found', version },
    })
  }

  const validation = validateLayoutDoc(snapshot.doc)
  if (validation.errors.length) {
    throwLayoutInvalid(validation.errors)
  }
  const doc = validation.doc as LayoutDoc

  const currentVersion = Number(layout.version ?? 1)
  const now = new Date()

  const updated = await db.update(tables.layouts).set({
    doc,
    version: currentVersion + 1,
    // 回滚内容回到草稿，显式发布后才对外生效（与 PUT 一致）
    status: 'draft',
    updatedBy: admin.dbId,
    updatedAt: now,
  }).where(and(
    eq(tables.layouts.id, id),
    eq(tables.layouts.version, currentVersion),
  )).returning()

  if (!updated[0]) {
    const latest = await loadLayoutRow(id)
    if (!latest) {
      throw createError({ statusCode: 404, message: '画布不存在' })
    }
    throwLayoutVersionConflict(Number(latest.version ?? 1))
  }

  log.info('admin.layout.rolled_back', {
    by: admin.dbId,
    layoutId: id,
    fromVersion: currentVersion,
    toVersion: currentVersion + 1,
    rolledBackTo: version,
  })

  event.context.audit = {
    meta: {
      fromVersion: currentVersion,
      toVersion: currentVersion + 1,
      rolledBackTo: version,
    },
  }

  return { layout: toLayoutRecord(updated[0]) }
})
