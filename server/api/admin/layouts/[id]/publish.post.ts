import { and, eq } from 'drizzle-orm'
import type { LayoutDoc } from '~~/shared/layout'
import {
  collectLayoutDeviceIds,
  validateLayoutDoc,
  type LayoutDeviceInfo,
} from '~~/server/utils/layout'
import {
  isUniqueViolation,
  loadLayoutDevices,
  loadLayoutRow,
  throwLayoutInvalid,
  throwLayoutVersionConflict,
  toLayoutRecord,
} from '../index.get'
import { parseLayoutVersion } from '../index.post'

/**
 * 写快照 + 置 published 的短事务。
 * SQLite（better-sqlite3）的事务回调必须同步，所以按方言分两条路径
 * （与 server/utils/automation/engine.ts 的写法一致）。
 * 返回 null 表示 version 在读/写之间被改（乐观锁冲突）。
 */
async function commitPublish(
  layoutId: number,
  version: number,
  doc: LayoutDoc,
  publishedBy: number,
  now: Date,
): Promise<Record<string, any> | null> {
  const snapshot = { layoutId, version, doc, publishedBy, publishedAt: now }
  const fields = {
    status: 'published',
    publishedAt: now,
    updatedAt: now,
    updatedBy: publishedBy,
  }

  if (dbIsPg) {
    return await db.transaction(async (tx: any) => {
      const updated = await tx.update(tables.layouts)
        .set(fields)
        .where(and(eq(tables.layouts.id, layoutId), eq(tables.layouts.version, version)))
        .returning()
      if (!updated[0]) return null
      await tx.insert(tables.layoutVersions).values(snapshot)
      return updated[0]
    })
  }

  return db.transaction((tx: any) => {
    const updated = tx.update(tables.layouts)
      .set(fields)
      .where(and(eq(tables.layouts.id, layoutId), eq(tables.layouts.version, version)))
      .returning()
      .all()
    if (!updated[0]) return null
    tx.insert(tables.layoutVersions).values(snapshot).run()
    return updated[0]
  })
}

/**
 * POST /api/admin/layouts/[id]/publish
 *
 * - body.version 必须等于当前 version，否则 409（带当前 version）；
 * - 校验失败返回 400 + errors[]：结构问题 + 设备不存在/已停用 + 重复 deviceId + 坐标越界；
 * - 成功：写 layout_versions（version = 当前 version）、status=published、publishedAt。
 *   发布不额外 +1：layout.version 是保存代次，快照版本就是被发布的那个代次；
 *   重复发布同一版本按幂等成功返回（不会重复写快照）。
 */
export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const id = requireIntParam(event, 'id')
  const body = await readObjectBody(event)

  const version = parseLayoutVersion(body.version)

  const row = await loadLayoutRow(id)
  if (!row) {
    throw createError({ statusCode: 404, message: '画布不存在' })
  }

  const currentVersion = Number(row.version ?? 1)
  if (version !== currentVersion) {
    throwLayoutVersionConflict(currentVersion)
  }

  // 幂等：同一 version 已发布过（status 仍是 published）直接返回，不重复写快照
  const existingSnapshots = await db
    .select({ id: tables.layoutVersions.id })
    .from(tables.layoutVersions)
    .where(and(
      eq(tables.layoutVersions.layoutId, id),
      eq(tables.layoutVersions.version, version),
    ))
    .limit(1)

  if (existingSnapshots[0]) {
    if (row.status === 'published') {
      event.context.audit = { skip: true }
      return { layout: toLayoutRecord(row), snapshotVersion: version }
    }
    throw createError({
      statusCode: 409,
      message: `版本 v${version} 已发布过，请先保存新版本`,
      data: { code: 'layout_already_published', version },
    })
  }

  // 结构 + 设备存在/active 一次汇总（errors[] 直接给画布 UI 展示）
  const deviceIds = collectLayoutDeviceIds(row.doc)
  const devices: Map<number, LayoutDeviceInfo> = await loadLayoutDevices(deviceIds)
  const validation = validateLayoutDoc(row.doc, { devices })
  if (validation.errors.length) {
    throwLayoutInvalid(validation.errors)
  }
  const doc = validation.doc as LayoutDoc

  const now = new Date()
  let published: Record<string, any> | null
  try {
    published = await commitPublish(id, version, doc, admin.dbId, now)
  } catch (err) {
    if (isUniqueViolation(err)) {
      // 并发发布同一版本：另一个请求刚写完快照
      throw createError({
        statusCode: 409,
        message: '画布刚被发布，请刷新后重试',
        data: { code: 'layout_version_conflict', version, currentVersion: version },
      })
    }
    throw err
  }

  if (!published) {
    const latest = await loadLayoutRow(id)
    if (!latest) {
      throw createError({ statusCode: 404, message: '画布不存在' })
    }
    throwLayoutVersionConflict(Number(latest.version ?? 1))
  }

  log.info('admin.layout.published', {
    by: admin.dbId,
    layoutId: id,
    version,
    snapshotVersion: version,
    nodeCount: doc.nodes.length,
  })

  event.context.audit = { meta: { version, nodeCount: doc.nodes.length } }

  return { layout: toLayoutRecord(published), snapshotVersion: version }
})
