import { and, eq, gte, sql } from 'drizzle-orm'

const MAX_DAYS = 365

export default defineEventHandler(async (event) => {
  await requireAdmin(event)
  const id = requireIntParam(event, 'id')

  const daysRaw = Number(getQuery(event).days)
  const days = Number.isInteger(daysRaw) && daysRaw >= 1 && daysRaw <= MAX_DAYS ? daysRaw : 30

  const rows = await db
    .select()
    .from(tables.persons)
    .where(eq(tables.persons.id, id))
    .limit(1)

  const person = rows[0]
  if (!person) {
    throw createError({ statusCode: 404, message: '人员不存在' })
  }

  const now = new Date()
  const todayKey = shanghaiDayKey(now)
  const todayStart = shanghaiDayStart(todayKey)
  const from = new Date(todayStart.getTime() - (days - 1) * 86_400_000)

  const daily = []
  const byDay = new Map<string, { date: string, count: number, in: number, out: number, unknown: number }>()

  for (let i = days - 1; i >= 0; i--) {
    const date = shanghaiDayKey(new Date(todayStart.getTime() - i * 86_400_000))
    const entry = { date, count: 0, in: 0, out: 0, unknown: 0 }
    daily.push(entry)
    byDay.set(date, entry)
  }

  const eventRows = await db
    .select({
      occurredAt: tables.checkinEvents.occurredAt,
      direction: tables.checkinEvents.direction,
    })
    .from(tables.checkinEvents)
    .where(and(
      eq(tables.checkinEvents.personId, id),
      gte(tables.checkinEvents.occurredAt, from),
    ))

  const directionCounts = { in: 0, out: 0, unknown: 0 }
  let firstAt: Date | null = null
  let lastAt: Date | null = null

  for (const row of eventRows) {
    const occurredAt = new Date(row.occurredAt)
    const day = byDay.get(shanghaiDayKey(occurredAt))
    const direction = row.direction === 'in' || row.direction === 'out' ? row.direction : 'unknown'

    directionCounts[direction] += 1
    if (day) {
      day.count += 1
      day[direction] += 1
    }

    if (!firstAt || occurredAt < firstAt) firstAt = occurredAt
    if (!lastAt || occurredAt > lastAt) lastAt = occurredAt
  }

  const allTimeRows = await db
    .select({ count: sql<number>`count(*)` })
    .from(tables.checkinEvents)
    .where(eq(tables.checkinEvents.personId, id))

  const allTime = Number(allTimeRows[0]?.count ?? 0)

  return {
    person: toAdminPerson(person),
    window: {
      days,
      from: from.toISOString(),
      to: now.toISOString(),
    },
    totals: {
      allTime,
      inWindow: eventRows.length,
      today: byDay.get(todayKey)?.count ?? 0,
      direction: directionCounts,
    },
    firstAt: toIso(firstAt),
    lastAt: toIso(lastAt),
    daily,
  }
})
