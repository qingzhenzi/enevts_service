import { and, eq } from 'drizzle-orm'
import type { LayoutDoc } from '~~/shared/layout'
import { validateLayoutDoc } from '~~/server/utils/layout'
import {
  ensureLayoutNameAvailable,
  isUniqueViolation,
  loadLayoutRow,
  throwLayoutInvalid,
  throwLayoutVersionConflict,
  toLayoutRecord,
} from './index.get'
import {
  parseLayoutBackgroundUrl,
  parseLayoutDimension,
  parseLayoutName,
  parseLayoutVersion,
} from './index.post'

/**
 * PUT /api/admin/layouts/[id]
 *
 * 乐观锁：body.version 必须等于当前 layouts.version，否则 409（带当前 version）。
 * 保存成功：version+1、status=draft（已发布的画布重新变草稿）、updatedBy=当前管理员。
 * 这里只做 doc 结构校验；设备存在/启用留到发布（草稿允许先摆位、后配设备）。
 */
export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const id = requireIntParam(event, 'id')
  // 500 个节点 + label 可能超过 64KB 默认上限，画布单独放宽
  const body = await readObjectBody(event, 1024 * 1024)

  const version = parseLayoutVersion(body.version)

  const existing = await loadLayoutRow(id)
  if (!existing) {
    throw createError({ statusCode: 404, message: '画布不存在' })
  }

  const currentVersion = Number(existing.version ?? 1)
  if (version !== currentVersion) {
    throwLayoutVersionConflict(currentVersion)
  }

  const validation = validateLayoutDoc(body.doc)
  if (validation.errors.length) throwLayoutInvalid(validation.errors)
  const doc = validation.doc as LayoutDoc

  const name = body.name === undefined ? existing.name : parseLayoutName(body.name)
  const width = body.width === undefined
    ? Number(existing.width ?? 1920)
    : parseLayoutDimension(body.width, 'width', Number(existing.width ?? 1920))
  const height = body.height === undefined
    ? Number(existing.height ?? 1080)
    : parseLayoutDimension(body.height, 'height', Number(existing.height ?? 1080))
  const backgroundUrl = 'backgroundUrl' in body
    ? parseLayoutBackgroundUrl(body.backgroundUrl)
    : (existing.backgroundUrl ?? null)

  if (name !== existing.name) {
    await ensureLayoutNameAvailable(existing.siteId ?? null, name, id)
  }

  const nextVersion = currentVersion + 1
  const now = new Date()

  let updated: Record<string, any>[]
  try {
    updated = await db.update(tables.layouts).set({
      name,
      width,
      height,
      backgroundUrl,
      doc,
      version: nextVersion,
      // 任何保存都回到草稿：已发布内容需重新发布才生效（设计 §8.2）
      status: 'draft',
      updatedBy: admin.dbId,
      updatedAt: now,
    }).where(and(
      eq(tables.layouts.id, id),
      eq(tables.layouts.version, currentVersion),
    )).returning()
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw createError({
        statusCode: 409,
        message: `同名画布已存在：${name}`,
        data: { code: 'layout_name_conflict', name },
      })
    }
    throw err
  }

  if (!updated[0]) {
    // 读到写之间被别人改了：把最新 version 返回给前端
    const latest = await loadLayoutRow(id)
    if (!latest) {
      throw createError({ statusCode: 404, message: '画布不存在' })
    }
    throwLayoutVersionConflict(Number(latest.version ?? 1))
  }

  log.info('admin.layout.updated', {
    by: admin.dbId,
    layoutId: id,
    fromVersion: currentVersion,
    toVersion: nextVersion,
    nodeCount: doc.nodes.length,
    status: 'draft',
  })

  event.context.audit = {
    meta: {
      fromVersion: currentVersion,
      toVersion: nextVersion,
      nodeCount: doc.nodes.length,
      status: 'draft',
    },
  }

  return { layout: toLayoutRecord(updated[0]) }
})
