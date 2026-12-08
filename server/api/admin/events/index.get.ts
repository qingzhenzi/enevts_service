import { and, desc, eq, gte, lte, sql } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  await requireAdmin(event)

  const query = getQuery(event)
  const { limit, offset } = parsePagination(event)

  const conditions: any[] = []

  const deviceId = Number(query.deviceId)
  if (query.deviceId !== undefined && query.deviceId !== '') {
    if (!Number.isInteger(deviceId) || deviceId <= 0) {
      throw createError({ statusCode: 400, message: 'deviceId 无效' })
    }
    conditions.push(eq(tables.checkinEvents.deviceId, deviceId))
  }

  if (query.personId !== undefined && query.personId !== '') {
    const personId = Number(query.personId)
    if (!Number.isInteger(personId) || personId <= 0) {
      throw createError({ statusCode: 400, message: 'personId 无效' })
    }
    conditions.push(eq(tables.checkinEvents.personId, personId))
  }

  // 设备侧只知道 uid，后台按 uid 查更方便
  const personUid = String(query.personUid ?? '').trim()
  if (personUid) {
    const person = await findPersonByUid(personUid)
    if (!person) {
      return { items: [], total: 0, limit, offset }
    }
    conditions.push(eq(tables.checkinEvents.personId, person.id))
  }

  const directionParam = String(query.direction ?? '').trim()
  if (directionParam) {
    const direction = normalizeCheckinDirection(directionParam)
    if (direction === undefined) {
      throw createError({ statusCode: 400, message: 'direction 只能是 in 或 out' })
    }
    if (direction) conditions.push(eq(tables.checkinEvents.direction, direction))
  }

  if (query.from !== undefined && query.from !== '') {
    conditions.push(gte(tables.checkinEvents.occurredAt, parseUtcDate(query.from, 'from')))
  }
  if (query.to !== undefined && query.to !== '') {
    conditions.push(lte(tables.checkinEvents.occurredAt, parseUtcDate(query.to, 'to')))
  }

  const where = conditions.length ? and(...conditions) : undefined

  const rows = await db
    .select({
      id: tables.checkinEvents.id,
      occurredAt: tables.checkinEvents.occurredAt,
      receivedAt: tables.checkinEvents.receivedAt,
      clientEventId: tables.checkinEvents.clientEventId,
      direction: tables.checkinEvents.direction,
      meta: tables.checkinEvents.meta,
      sourceIp: tables.checkinEvents.sourceIp,
      deviceId: tables.checkinEvents.deviceId,
      devicePublicId: tables.devices.publicId,
      deviceName: tables.devices.name,
      personId: tables.checkinEvents.personId,
      personUid: tables.persons.uid,
      personName: tables.persons.name,
      personDepartment: tables.persons.department,
    })
    .from(tables.checkinEvents)
    .innerJoin(tables.devices, eq(tables.checkinEvents.deviceId, tables.devices.id))
    .innerJoin(tables.persons, eq(tables.checkinEvents.personId, tables.persons.id))
    .where(where)
    .orderBy(desc(tables.checkinEvents.occurredAt), desc(tables.checkinEvents.id))
    .limit(limit)
    .offset(offset)

  const counted = await db
    .select({ count: sql<number>`count(*)` })
    .from(tables.checkinEvents)
    .where(where)

  return {
    items: rows.map(row => ({
      id: row.id,
      occurredAt: toIso(row.occurredAt),
      receivedAt: toIso(row.receivedAt),
      clientEventId: row.clientEventId ?? null,
      direction: row.direction ?? null,
      meta: row.meta ?? null,
      sourceIp: row.sourceIp ?? null,
      device: {
        id: row.deviceId,
        publicId: row.devicePublicId,
        name: row.deviceName,
      },
      person: {
        id: row.personId,
        uid: row.personUid,
        name: row.personName,
        department: row.personDepartment ?? null,
      },
    })),
    total: Number(counted[0]?.count ?? 0),
    limit,
    offset,
  }
})
