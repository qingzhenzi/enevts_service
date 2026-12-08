import { and, eq } from 'drizzle-orm'

// meta 上限 128 KB；请求体留出余量给 personUid/occurredAt 等字段
const EVENT_META_MAX_BYTES = 128 * 1024
const EVENT_BODY_MAX_BYTES = 256 * 1024

/**
 * 设备打卡上报。
 *
 * - 设备身份只来自令牌，body 里没有也不接受 deviceId
 * - 人员用 uid 定位，设备不需要知道数据库 id
 * - clientEventId 用于幂等：同设备重复上报只落一条
 */
export default defineEventHandler(async (event) => {
  const device = await requireDevice(event)
  const body = await readObjectBody(event, EVENT_BODY_MAX_BYTES)

  const personUid = typeof body.personUid === 'string' ? body.personUid.trim() : ''
  if (!personUid || personUid.length > 64) {
    throw createError({ statusCode: 400, message: 'personUid 必填，且不超过 64 个字符' })
  }

  const settings = await getAppSettings()

  const occurredAt = parseUtcDate(body.occurredAt, 'occurredAt')
  const now = Date.now()

  if (occurredAt.getTime() > now + settings.eventMaxFutureSec * 1000) {
    throw createError({
      statusCode: 422,
      message: 'occurredAt 超出允许的未来时间，请校准设备时钟',
      data: { code: 'clock_skew_ahead' },
    })
  }
  if (occurredAt.getTime() < now - settings.eventMaxAgeDays * 86_400_000) {
    throw createError({
      statusCode: 422,
      message: 'occurredAt 过于老旧，超出可补录范围',
      data: { code: 'event_too_old' },
    })
  }

  const clientEventId = parseOptionalText(body.clientEventId, 'clientEventId', 128)
  const meta = parseJsonObject(body.meta, 'meta', EVENT_META_MAX_BYTES)

  // 进入/离开：优先用顶层 direction，兼容设备放在 meta.direction 里
  const metaDirection = meta && typeof meta === 'object' ? (meta as Record<string, unknown>).direction : undefined
  const rawDirection = body.direction === undefined || body.direction === null || body.direction === ''
    ? metaDirection
    : body.direction
  const direction = normalizeCheckinDirection(rawDirection)
  if (direction === undefined) {
    throw createError({ statusCode: 400, message: 'direction 只能是 in/out（或 enter/leave）' })
  }

  const person = await findPersonByUid(personUid)
  if (!person) {
    throw createError({
      statusCode: 422,
      message: '人员不存在',
      data: { code: 'unknown_person', personUid },
    })
  }
  if (person.status !== 'active') {
    throw createError({
      statusCode: 422,
      message: '人员已停用或归档',
      data: { code: 'person_inactive', personUid },
    })
  }

  const values = {
    deviceId: device.id,
    personId: person.id,
    occurredAt,
    receivedAt: new Date(now),
    clientEventId,
    direction,
    meta,
    sourceIp: event.context.clientIp || null,
  }

  const inserted = clientEventId
    ? await db.insert(tables.checkinEvents).values(values)
      .onConflictDoNothing({ target: [tables.checkinEvents.deviceId, tables.checkinEvents.clientEventId] })
      .returning({ id: tables.checkinEvents.id })
    : await db.insert(tables.checkinEvents).values(values).returning({ id: tables.checkinEvents.id })

  if (inserted[0]) {
    setResponseStatus(event, 201)
    log.info('device.event.recorded', {
      device: device.publicId,
      eventId: inserted[0].id,
      personId: person.id,
    })
    return {
      ok: true,
      eventId: inserted[0].id,
      deduplicated: false,
      direction,
      receivedAt: new Date(now).toISOString(),
    }
  }

  // 唯一键冲突：同一设备重复上报同一条事件，返回已有记录，视为成功
  const existing = await db
    .select({ id: tables.checkinEvents.id, direction: tables.checkinEvents.direction })
    .from(tables.checkinEvents)
    .where(and(
      eq(tables.checkinEvents.deviceId, device.id),
      eq(tables.checkinEvents.clientEventId, clientEventId as string),
    ))
    .limit(1)

  return {
    ok: true,
    eventId: existing[0]?.id ?? null,
    deduplicated: true,
    direction: existing[0]?.direction ?? null,
    receivedAt: new Date(now).toISOString(),
  }
})
