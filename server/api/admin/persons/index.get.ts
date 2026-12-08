import { and, asc, eq, sql } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  await requireAdmin(event)

  const { limit, offset } = parsePagination(event)
  const search = String(getQuery(event).q ?? '').trim().toLowerCase()
  const status = String(getQuery(event).status ?? '').trim()

  const conditions: any[] = []
  if (search) {
    const pattern = `%${search}%`
    conditions.push(sql`(
      lower(${tables.persons.uid}) like ${pattern}
      or lower(coalesce(${tables.persons.code}, '')) like ${pattern}
      or lower(${tables.persons.name}) like ${pattern}
      or lower(coalesce(${tables.persons.department}, '')) like ${pattern}
    )`)
  }
  if (status === 'active' || status === 'disabled' || status === 'archived') {
    conditions.push(eq(tables.persons.status, status))
  }
  const where = conditions.length ? and(...conditions) : undefined

  const rows = await db
    .select()
    .from(tables.persons)
    .where(where)
    .orderBy(asc(tables.persons.id))
    .limit(limit)
    .offset(offset)

  const counted = await db
    .select({ count: sql<number>`count(*)` })
    .from(tables.persons)
    .where(where)

  return {
    items: rows.map(toAdminPerson),
    total: Number(counted[0]?.count ?? 0),
    limit,
    offset,
  }
})
