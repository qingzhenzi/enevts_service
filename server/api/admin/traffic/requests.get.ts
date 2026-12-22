import { and, desc, eq, gte, like, lt, or, sql } from 'drizzle-orm'
import { toIso } from '../../../utils/datetime'

/** 路径分析页「请求明细」：窗口内的逐条请求（路径 × 用户/IP），支持路径/用户/IP/状态过滤与分页（管理员）。 */
const RANGE_MS: Record<string, number> = {
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
  '30d': 30 * 24 * 60 * 60_000,
}

export default defineEventHandler(async (event) => {
  await requireAdmin(event)
  const query = getQuery(event)
  const { limit, offset } = parsePagination(event)
  const range = String(query.range ?? '24h')
  const since = new Date(Date.now() - (RANGE_MS[range] ?? RANGE_MS['24h']))

  const conditions: any[] = [gte(tables.requestLogs.createdAt, since)]
  const q = String(query.q ?? '').trim()
  if (q) conditions.push(like(tables.requestLogs.path, `%${q}%`))
  const kind = String(query.kind ?? '')
  if (kind === 'api' || kind === 'page') conditions.push(eq(tables.requestLogs.kind, kind))
  const statusClass = String(query.status ?? '')
  if (statusClass === 'ok') conditions.push(lt(tables.requestLogs.status, 400))
  else if (statusClass === 'error') conditions.push(gte(tables.requestLogs.status, 400))
  else if (statusClass === '4xx') conditions.push(and(gte(tables.requestLogs.status, 400), lt(tables.requestLogs.status, 500)))
  else if (statusClass === '5xx') conditions.push(gte(tables.requestLogs.status, 500))
  const user = String(query.user ?? '').trim()
  if (user) {
    const pattern = `%${user}%`
    conditions.push(or(
      like(tables.requestLogs.userName, pattern),
      like(tables.requestLogs.userEmail, pattern),
    ))
  }
  const ip = String(query.ip ?? '').trim()
  if (ip) conditions.push(like(tables.requestLogs.ip, `%${ip}%`))

  const where = and(...conditions)
  const rows = await db
    .select()
    .from(tables.requestLogs)
    .where(where)
    .orderBy(desc(tables.requestLogs.createdAt), desc(tables.requestLogs.id))
    .limit(limit)
    .offset(offset)

  const counted = await db
    .select({ count: sql<number>`count(*)` })
    .from(tables.requestLogs)
    .where(where)

  return {
    items: rows.map((row: any) => ({
      id: row.id,
      createdAt: toIso(row.createdAt),
      method: row.method,
      path: row.path,
      kind: row.kind,
      status: row.status,
      durationMs: row.durationMs,
      bytesOut: row.bytesOut,
      ip: row.ip ?? null,
      userId: row.userId ?? null,
      userName: row.userName ?? null,
      userEmail: row.userEmail ?? null,
    })),
    total: Number(counted[0]?.count ?? 0),
    limit,
    offset,
  }
})
