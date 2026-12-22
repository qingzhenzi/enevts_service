import { and, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  await requireAdmin(event)

  const query = getQuery(event)
  const { limit, offset } = parsePagination(event)
  const conditions: any[] = []

  const search = String(query.q ?? '').trim().toLowerCase()
  if (search) {
    const pattern = `%${search}%`
    conditions.push(sql`(
      lower(coalesce(${tables.auditEvents.actorName}, '')) like ${pattern}
      or lower(coalesce(${tables.auditEvents.actorEmail}, '')) like ${pattern}
      or lower(${tables.auditEvents.action}) like ${pattern}
      or lower(coalesce(${tables.auditEvents.targetType}, '')) like ${pattern}
      or lower(coalesce(${tables.auditEvents.targetId}, '')) like ${pattern}
      or lower(coalesce(${tables.auditEvents.ip}, '')) like ${pattern}
      or lower(coalesce(${tables.auditEvents.requestId}, '')) like ${pattern}
    )`)
  }

  // action 支持逗号分隔多值（如概览登录卡片跳转：auth.login,auth.login.totp）
  const actions = String(query.action ?? '').split(',').map(s => s.trim()).filter(Boolean)
  if (actions.length === 1) conditions.push(eq(tables.auditEvents.action, actions[0]))
  else if (actions.length > 1) conditions.push(inArray(tables.auditEvents.action, actions))

  const outcome = String(query.outcome ?? '').trim()
  if (outcome) {
    if (outcome !== 'success' && outcome !== 'failure') {
      throw createError({ statusCode: 400, message: 'outcome 只能是 success 或 failure' })
    }
    conditions.push(eq(tables.auditEvents.outcome, outcome))
  }

  const targetType = String(query.targetType ?? '').trim()
  if (targetType) conditions.push(eq(tables.auditEvents.targetType, targetType))

  if (query.actorId !== undefined && query.actorId !== '') {
    const actorId = Number(query.actorId)
    if (!Number.isInteger(actorId) || actorId <= 0) {
      throw createError({ statusCode: 400, message: 'actorId 无效' })
    }
    conditions.push(eq(tables.auditEvents.actorId, actorId))
  }

  if (query.from !== undefined && query.from !== '') {
    conditions.push(gte(tables.auditEvents.createdAt, parseUtcDate(query.from, 'from')))
  }
  if (query.to !== undefined && query.to !== '') {
    conditions.push(lte(tables.auditEvents.createdAt, parseUtcDate(query.to, 'to')))
  }

  const where = conditions.length ? and(...conditions) : undefined

  const rows = await db
    .select({
      id: tables.auditEvents.id,
      actorId: tables.auditEvents.actorId,
      actorName: tables.auditEvents.actorName,
      actorEmail: tables.auditEvents.actorEmail,
      action: tables.auditEvents.action,
      targetType: tables.auditEvents.targetType,
      targetId: tables.auditEvents.targetId,
      outcome: tables.auditEvents.outcome,
      ip: tables.auditEvents.ip,
      requestId: tables.auditEvents.requestId,
      meta: tables.auditEvents.meta,
      createdAt: tables.auditEvents.createdAt,
    })
    .from(tables.auditEvents)
    .where(where)
    .orderBy(desc(tables.auditEvents.createdAt), desc(tables.auditEvents.id))
    .limit(limit)
    .offset(offset)

  const counted = await db
    .select({ count: sql<number>`count(*)` })
    .from(tables.auditEvents)
    .where(where)

  return {
    items: rows.map(row => ({
      id: row.id,
      createdAt: toIso(row.createdAt),
      actorId: row.actorId ?? null,
      actorName: row.actorName ?? null,
      actorEmail: row.actorEmail ?? null,
      action: row.action,
      targetType: row.targetType ?? null,
      targetId: row.targetId ?? null,
      outcome: row.outcome,
      ip: row.ip ?? null,
      requestId: row.requestId ?? null,
      meta: row.meta ?? null,
    })),
    total: Number(counted[0]?.count ?? 0),
    limit,
    offset,
  }
})
