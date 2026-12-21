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

  // 全量统计（不受搜索条件影响），供后台概览和设备页 KPI 使用
  const allDevices = await db
    .select({ id: tables.devices.id, status: tables.devices.status })
    .from(tables.devices)
  const summary = { total: allDevices.length, online: 0, offline: 0, disabled: 0 }
  for (const device of allDevices) {
    if (device.status !== 'active') summary.disabled++
    else if (openSet.has(device.id)) summary.online++
    else summary.offline++
  }

  return {
    items: rows.map(row => ({
      ...toAdminDevice(row),
      online: row.status === 'active' && openSet.has(row.id),
      activeTokens: counts.get(row.id) ?? 0,
    })),
    total: Number(counted[0]?.count ?? 0),
    summary,
    limit,
    offset,
  }
})
