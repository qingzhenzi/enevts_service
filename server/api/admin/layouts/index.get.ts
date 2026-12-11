import { and, desc, eq, inArray, isNull, ne } from 'drizzle-orm'
import type {
  LayoutDoc,
  LayoutRecord,
  LayoutStatus,
  LayoutSummary,
} from '~~/shared/layout'
import { createEmptyLayoutDoc, type LayoutDeviceInfo } from '~~/server/utils/layout'
import { toIso } from '~~/server/utils/datetime'

/**
 * 画布列表 / 详情 / 发布 / 回滚共用的取数与形状转换。
 *
 * 数据库行 → API 形状的转换集中在这里，避免各路由拼出不一致的字段
 * （时间统一 ISO 8601、status 只暴露 draft|published）。设计 §9.4、§10.1。
 */

export function toLayoutSummary(row: Record<string, any>): LayoutSummary {
  const status: LayoutStatus = row.status === 'published' ? 'published' : 'draft'
  return {
    id: Number(row.id),
    siteId: row.siteId ?? null,
    name: row.name,
    width: Number(row.width ?? 1920),
    height: Number(row.height ?? 1080),
    backgroundUrl: row.backgroundUrl ?? null,
    version: Number(row.version ?? 1),
    status,
    publishedAt: toIso(row.publishedAt),
    updatedBy: row.updatedBy ?? null,
    createdAt: toIso(row.createdAt) as string,
    updatedAt: toIso(row.updatedAt) as string,
  }
}

export function toLayoutRecord(row: Record<string, any>): LayoutRecord {
  return {
    ...toLayoutSummary(row),
    doc: (row.doc ?? createEmptyLayoutDoc()) as LayoutDoc,
  }
}

/** 按 id 取画布行；找不到返回 null，由调用方决定 404 */
export async function loadLayoutRow(id: number): Promise<Record<string, any> | null> {
  const rows = await db
    .select()
    .from(tables.layouts)
    .where(eq(tables.layouts.id, id))
    .limit(1)
  return rows[0] ?? null
}

/** 发布校验用：一次查出 doc 引用的所有设备（不存在的 id 不会出现在 Map 里） */
export async function loadLayoutDevices(ids: number[]): Promise<Map<number, LayoutDeviceInfo>> {
  if (!ids.length) return new Map()
  const rows = await db
    .select({
      id: tables.devices.id,
      name: tables.devices.name,
      status: tables.devices.status,
    })
    .from(tables.devices)
    .where(inArray(tables.devices.id, ids))
  return new Map(rows.map(row => [row.id, row as LayoutDeviceInfo]))
}

/**
 * (siteId, name) 唯一：schema 有 uniqueIndex，这里先查一次给出 409 而不是 500。
 * SQLite 下 siteId 为 NULL 时唯一索引不生效，所以 NULL 要用 isNull 单独比较。
 */
export async function ensureLayoutNameAvailable(
  siteId: number | null,
  name: string,
  excludeId?: number,
): Promise<void> {
  const conditions: any[] = [
    eq(tables.layouts.name, name),
    siteId === null ? isNull(tables.layouts.siteId) : eq(tables.layouts.siteId, siteId),
  ]
  if (excludeId !== undefined) conditions.push(ne(tables.layouts.id, excludeId))

  const rows = await db
    .select({ id: tables.layouts.id })
    .from(tables.layouts)
    .where(and(...conditions))
    .limit(1)

  if (rows[0]) {
    throw createError({
      statusCode: 409,
      message: `同名画布已存在：${name}`,
      data: { code: 'layout_name_conflict', name },
    })
  }
}

/** 乐观锁冲突：409 且带当前 version，前端可提示“画布已被他人修改” */
export function throwLayoutVersionConflict(currentVersion: number): never {
  throw createError({
    statusCode: 409,
    message: '画布已被他人修改，请刷新后重试',
    data: {
      code: 'layout_version_conflict',
      // 两个名字都给，兼容前端读 version / currentVersion 的两种写法
      version: currentVersion,
      currentVersion,
    },
  })
}

/** 内容校验失败：400 + errors[]，画布 UI 逐条展示（发布/保存共用） */
export function throwLayoutInvalid(errors: string[]): never {
  throw createError({
    statusCode: 400,
    message: errors[0] || '画布内容不合法',
    data: { code: 'layout_invalid', errors },
  })
}

/** 并发写触发唯一索引时的兜底识别（SQLite / PG 报错文案不同） */
export function isUniqueViolation(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return /unique constraint|duplicate key|UNIQUE constraint failed/i.test(message)
}

/** 列表：?siteId= 过滤；画布数量少，不分页，保持契约的 { items, total } */
export default defineEventHandler(async (event) => {
  await requireAdmin(event)

  const query = getQuery(event)
  const conditions: any[] = []

  if (query.siteId !== undefined && query.siteId !== '') {
    const siteId = Number(query.siteId)
    if (!Number.isInteger(siteId) || siteId <= 0) {
      throw createError({ statusCode: 400, message: 'siteId 无效' })
    }
    conditions.push(eq(tables.layouts.siteId, siteId))
  }

  const rows = await db
    .select({
      id: tables.layouts.id,
      siteId: tables.layouts.siteId,
      name: tables.layouts.name,
      width: tables.layouts.width,
      height: tables.layouts.height,
      backgroundUrl: tables.layouts.backgroundUrl,
      version: tables.layouts.version,
      status: tables.layouts.status,
      publishedAt: tables.layouts.publishedAt,
      updatedBy: tables.layouts.updatedBy,
      createdAt: tables.layouts.createdAt,
      updatedAt: tables.layouts.updatedAt,
    })
    .from(tables.layouts)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(tables.layouts.updatedAt))

  return {
    items: rows.map(toLayoutSummary),
    total: rows.length,
  }
})
