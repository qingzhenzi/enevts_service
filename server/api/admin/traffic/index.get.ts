import { and, desc, eq, gte, like, sql } from 'drizzle-orm'
import { toIso } from '../../../utils/datetime'

/** 路径分析页「按路径汇总」：窗口内逐路径聚合请求数、错误数、涉及用户/IP 数（管理员）。 */
const RANGE_MS: Record<string, number> = {
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
  '30d': 30 * 24 * 60 * 60_000,
}

export default defineEventHandler(async (event) => {
  await requireAdmin(event)
  const query = getQuery(event)
  const range = String(query.range ?? '24h')
  const since = new Date(Date.now() - (RANGE_MS[range] ?? RANGE_MS['24h']))

  const conditions: any[] = [gte(tables.requestLogs.createdAt, since)]
  const q = String(query.q ?? '').trim()
  if (q) conditions.push(like(tables.requestLogs.path, `%${q}%`))
  const kind = String(query.kind ?? '')
  if (kind === 'api' || kind === 'page') conditions.push(eq(tables.requestLogs.kind, kind))

  const rows = await db
    .select({
      path: tables.requestLogs.path,
      kind: tables.requestLogs.kind,
      count: sql<number>`count(*)`,
      errors: sql<number>`sum(case when ${tables.requestLogs.status} >= 400 then 1 else 0 end)`,
      bytesOut: sql<number>`coalesce(sum(${tables.requestLogs.bytesOut}), 0)`,
      users: sql<number>`count(distinct ${tables.requestLogs.userId})`,
      ips: sql<number>`count(distinct ${tables.requestLogs.ip})`,
      lastAt: sql<Date>`max(${tables.requestLogs.createdAt})`,
    })
    .from(tables.requestLogs)
    .where(and(...conditions))
    .groupBy(tables.requestLogs.path, tables.requestLogs.kind)
    .orderBy(desc(sql`count(*)`))
    .limit(200)

  return {
    range: RANGE_MS[range] ? range : '24h',
    since: toIso(since),
    items: rows.map((row: any) => ({
      path: row.path,
      kind: row.kind,
      count: Number(row.count ?? 0),
      errors: Number(row.errors ?? 0),
      bytesOut: Number(row.bytesOut ?? 0),
      users: Number(row.users ?? 0),
      ips: Number(row.ips ?? 0),
      // sqlite 的 max(timestamp) 返回秒级 epoch 整数、pg 返回 Date，统一成 Date 再格式化
      lastAt: row.lastAt ? toIso(typeof row.lastAt === 'number' ? new Date(row.lastAt * 1000) : row.lastAt) : null,
    })),
  }
})
