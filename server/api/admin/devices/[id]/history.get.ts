import { and, desc, eq, gte, isNull, lte, or } from 'drizzle-orm'

const MAX_DAYS = 90

export default defineEventHandler(async (event) => {
  await requireAdmin(event)
  const id = requireIntParam(event, 'id')

  const daysRaw = Number(getQuery(event).days)
  const days = Number.isInteger(daysRaw) && daysRaw >= 1 && daysRaw <= MAX_DAYS ? daysRaw : 7

  const rows = await db
    .select()
    .from(tables.devices)
    .where(eq(tables.devices.id, id))
    .limit(1)

  const device = rows[0]
  if (!device) {
    throw createError({ statusCode: 404, message: '设备不存在' })
  }

  const now = new Date()
  const from = new Date(now.getTime() - days * 86_400_000)

  // 先把超时会话收尾，保证历史里不会出现"永远在线"的脏数据
  await sweepStaleDeviceSessions(id)

  const sessionRows = await db
    .select()
    .from(tables.deviceSessions)
    .where(and(
      eq(tables.deviceSessions.deviceId, id),
      lte(tables.deviceSessions.startedAt, now),
      or(
        isNull(tables.deviceSessions.endedAt),
        gte(tables.deviceSessions.endedAt, from),
      ),
    ))
    .orderBy(desc(tables.deviceSessions.startedAt))
    .limit(200)

  let onlineSeconds = 0
  let lastOnlineAt: Date | null = null

  const sessions = sessionRows.map((row) => {
    const startedAt = new Date(row.startedAt)
    const endedAt = row.endedAt ? new Date(row.endedAt) : null
    const effectiveEnd = endedAt ?? now

    const overlapStart = Math.max(startedAt.getTime(), from.getTime())
    const overlapEnd = Math.min(effectiveEnd.getTime(), now.getTime())
    const durationSec = Math.max(0, Math.floor((overlapEnd - overlapStart) / 1000))

    onlineSeconds += durationSec
    if (!lastOnlineAt || effectiveEnd > lastOnlineAt) lastOnlineAt = effectiveEnd

    return {
      id: row.id,
      startedAt: startedAt.toISOString(),
      endedAt: endedAt ? endedAt.toISOString() : null,
      durationSec,
      open: !endedAt,
      closeReason: row.closeReason ?? null,
      sourceIp: row.sourceIp ?? null,
    }
  })

  const windowStartMs = Math.max(from.getTime(), new Date(device.createdAt).getTime())
  const windowMs = Math.max(1, now.getTime() - windowStartMs)
  const uptimeRatio = Math.min(1, onlineSeconds / (windowMs / 1000))

  const activityRows = await db
    .select({
      id: tables.deviceActivities.id,
      type: tables.deviceActivities.type,
      createdAt: tables.deviceActivities.createdAt,
      meta: tables.deviceActivities.meta,
      actorId: tables.deviceActivities.actorId,
      actorName: tables.users.name,
      actorEmail: tables.users.email,
    })
    .from(tables.deviceActivities)
    .leftJoin(tables.users, eq(tables.deviceActivities.actorId, tables.users.id))
    .where(and(
      eq(tables.deviceActivities.deviceId, id),
      gte(tables.deviceActivities.createdAt, from),
    ))
    .orderBy(desc(tables.deviceActivities.createdAt))
    .limit(100)

  const recentEvents = await db
    .select({
      id: tables.checkinEvents.id,
      occurredAt: tables.checkinEvents.occurredAt,
      personUid: tables.persons.uid,
      personName: tables.persons.name,
    })
    .from(tables.checkinEvents)
    .innerJoin(tables.persons, eq(tables.checkinEvents.personId, tables.persons.id))
    .where(and(
      eq(tables.checkinEvents.deviceId, id),
      gte(tables.checkinEvents.occurredAt, from),
    ))
    .orderBy(desc(tables.checkinEvents.occurredAt))
    .limit(10)

  return {
    device: {
      ...toAdminDevice(device),
      online: sessions.some(session => session.open),
    },
    window: {
      days,
      from: from.toISOString(),
      to: now.toISOString(),
    },
    summary: {
      currentOnline: sessions.some(session => session.open),
      onlineSeconds,
      uptimeRatio,
      sessionCount: sessions.length,
      lastOnlineAt: lastOnlineAt ? lastOnlineAt.toISOString() : null,
    },
    sessions,
    activities: activityRows.map(row => ({
      id: row.id,
      type: row.type,
      createdAt: toIso(row.createdAt),
      meta: row.meta ?? null,
      actor: row.actorId
        ? { id: row.actorId, name: row.actorName ?? null, email: row.actorEmail ?? null }
        : null,
    })),
    recentEvents: recentEvents.map(row => ({
      id: row.id,
      occurredAt: toIso(row.occurredAt),
      person: { uid: row.personUid, name: row.personName },
    })),
  }
})
