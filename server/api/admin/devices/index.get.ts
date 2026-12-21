import { and, desc, eq, gt, isNull, or, sql } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  await requireAdmin(event)

  const { limit, offset } = parsePagination(event)
  const search = String(getQuery(event).q ?? '').trim().toLowerCase()
  const status = String(getQuery(event).status ?? '').trim()

  const conditions: any[] = []
  if (search) {
    const pattern = `%${search}%`
    conditions.push(sql`(
      lower(${tables.devices.publicId}) like ${pattern}
      or lower(${tables.devices.name}) like ${pattern}
    )`)
  }
  if (status === 'active' || status === 'disabled') {
    conditions.push(eq(tables.devices.status, status))
  }
  const where = conditions.length ? and(...conditions) : undefined

  const rows = await db
    .select()
    .from(tables.devices)
    .where(where)
    .orderBy(desc(tables.devices.createdAt))
    .limit(limit)
    .offset(offset)

  // 活跃令牌数量：让后台一眼看到哪台设备还有可用凭据
  const now = new Date()
  const tokenCounts = await db
    .select({ deviceId: tables.deviceTokens.deviceId, count: sql<number>`count(*)` })
    .from(tables.deviceTokens)
    .where(and(
      isNull(tables.deviceTokens.revokedAt),
      or(isNull(tables.deviceTokens.expiresAt), gt(tables.deviceTokens.expiresAt, now)),
    ))
    .groupBy(tables.deviceTokens.deviceId)
  const counts = new Map(tokenCounts.map(row => [row.deviceId, Number(row.count)]))

  const openSessions = await db
    .select({ deviceId: tables.deviceSessions.deviceId })
    .from(tables.deviceSessions)
    .where(isNull(tables.deviceSessions.endedAt))
  const openSet = new Set(openSessions.map(row => row.deviceId))

  const counted = await db
    .select({ count: sql<number>`count(*)` })
    .from(tables.devices)
    .where(where)

  return {
    items: rows.map(row => ({
      ...toAdminDevice(row),
      online: row.status === 'active' && openSet.has(row.id),
      activeTokens: counts.get(row.id) ?? 0,
    })),
    total: Number(counted[0]?.count ?? 0),
    limit,
    offset,
  }
})
