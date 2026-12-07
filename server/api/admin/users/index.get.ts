import { and, asc, sql } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  await requireAdmin(event)

  const { limit, offset } = parsePagination(event)
  const search = String(getQuery(event).q ?? '').trim().toLowerCase()

  const conditions: any[] = []
  if (search) {
    const pattern = `%${search}%`
    conditions.push(sql`(
      lower(${tables.users.username}) like ${pattern}
      or lower(coalesce(${tables.users.name}, '')) like ${pattern}
      or lower(coalesce(${tables.users.email}, '')) like ${pattern}
    )`)
  }

  const where = conditions.length ? and(...conditions) : undefined

  const rows = await db
    .select()
    .from(tables.users)
    .where(where)
    .orderBy(asc(tables.users.id))
    .limit(limit)
    .offset(offset)

  const counted = await db
    .select({ count: sql<number>`count(*)` })
    .from(tables.users)
    .where(where)

  return {
    items: rows.map(toAdminUser),
    total: Number(counted[0]?.count ?? 0),
    limit,
    offset,
  }
})
