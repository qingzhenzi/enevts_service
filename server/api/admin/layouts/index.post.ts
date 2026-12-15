import { eq } from 'drizzle-orm'
import type { LayoutDoc } from '~~/shared/layout'
import { createEmptyLayoutDoc, validateLayoutDoc } from '~~/server/utils/layout'
import {
  ensureLayoutNameAvailable,
  isUniqueViolation,
  throwLayoutInvalid,
  toLayoutRecord,
} from './index.get'

/** 画布名称：去空白、非空、≤64 */
export function parseLayoutName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw createError({ statusCode: 400, message: 'name 不能为空' })
  }
  const name = value.trim()
  if (name.length > 64) {
    throw createError({ statusCode: 400, message: 'name 不能超过 64 个字符' })
  }
  return name
}

/** 画布宽高：正整数；上限 20000 足够放楼层平面图 */
export function parseLayoutDimension(value: unknown, field: 'width' | 'height', fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 100 || parsed > 20_000) {
    throw createError({ statusCode: 400, message: `${field} 需为 100-20000 的整数` })
  }
  return parsed
}

/** 乐观锁版本号：必填正整数 */
export function parseLayoutVersion(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw createError({ statusCode: 400, message: 'version 必须是正整数' })
  }
  return parsed
}

/** 背景图地址：可空、去空白、≤2048（空串归一为 null 表示清除） */
export function parseLayoutBackgroundUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    throw createError({ statusCode: 400, message: 'backgroundUrl 必须是字符串' })
  }
  const url = value.trim()
  if (url.length > 2048) {
    throw createError({ statusCode: 400, message: 'backgroundUrl 不能超过 2048 个字符' })
  }
  return url || null
}

async function parseLayoutSiteId(value: unknown): Promise<number | null> {
  if (value === undefined || value === null || value === '') return null
  const siteId = Number(value)
  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw createError({ statusCode: 400, message: 'siteId 无效' })
  }

  const rows = await db
    .select({ id: tables.sites.id })
    .from(tables.sites)
    .where(eq(tables.sites.id, siteId))
    .limit(1)
  if (!rows[0]) {
    throw createError({ statusCode: 400, message: 'siteId 不存在' })
  }
  return siteId
}

/**
 * POST /api/admin/layouts
 * 新建画布；doc 缺省为空画布（nodes [] / viewport {0,0,1} / grid 8）。
 * 画布本身只是展示态，新建不校验设备是否存在（发布时才校验，设计 §8.5）。
 */
export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  // 500 个节点 + label 可能超过 64KB 默认上限，画布单独放宽
  const body = await readObjectBody(event, 1024 * 1024)

  const name = parseLayoutName(body.name)
  const siteId = await parseLayoutSiteId(body.siteId)
  const width = parseLayoutDimension(body.width, 'width', 1920)
  const height = parseLayoutDimension(body.height, 'height', 1080)
  const backgroundUrl = parseLayoutBackgroundUrl(body.backgroundUrl)

  let doc: LayoutDoc
  if (body.doc === undefined || body.doc === null) {
    doc = createEmptyLayoutDoc()
  } else {
    const validation = validateLayoutDoc(body.doc)
    if (validation.errors.length) throwLayoutInvalid(validation.errors)
    doc = validation.doc as LayoutDoc
  }

  await ensureLayoutNameAvailable(siteId, name)

  const now = new Date()
  try {
    const rows = await db.insert(tables.layouts).values({
      siteId,
      name,
      width,
      height,
      backgroundUrl,
      doc,
      version: 1,
      status: 'draft',
      updatedBy: admin.dbId,
      createdAt: now,
      updatedAt: now,
    }).returning()

    const created = rows[0]
    if (!created) {
      throw createError({ statusCode: 500, message: '画布创建失败，请重试' })
    }

    log.info('admin.layout.created', {
      by: admin.dbId,
      layoutId: created.id,
      siteId,
      name,
    })

    event.context.audit = {
      targetType: 'layout',
      targetId: created.id,
      meta: { name, siteId },
    }

    return { layout: toLayoutRecord(created) }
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
})
