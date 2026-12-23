import { and, desc, eq, gte, lt } from 'drizzle-orm'
import {
  attendanceSlotAt,
  attendanceSlotTime,
} from '~~/shared/attendance'
import { triggerAutomation } from '~~/server/utils/automation/engine'
import { currentTrace } from '~~/server/utils/trace'

// meta 上限 128 KB；请求体留出余量给 personUid/occurredAt 等字段
const EVENT_META_MAX_BYTES = 128 * 1024
const EVENT_BODY_MAX_BYTES = 256 * 1024

export type CheckinMethod = 'card' | 'pin' | 'face' | 'qr' | 'other' | 'unknown'

/**
 * 设备 meta.method 归一化（设计 §5.1 access.verified）：
 * - 缺失/空/非字符串 → unknown
 * - 认识的值 → card / pin / face / qr
 * - 其它非空值 → other（保留“设备有上报，但控制面不认识”的事实）
 */
export function normalizeCheckinMethod(value: unknown): CheckinMethod {
  if (typeof value !== 'string') return 'unknown'
  const method = value.trim().toLowerCase()
  if (!method) return 'unknown'
  if (method === 'card' || method === 'nfc' || method === 'ic') return 'card'
  if (method === 'pin' || method === 'password' || method === 'pincode') return 'pin'
  if (method === 'face' || method === 'faceid') return 'face'
  if (method === 'qr' || method === 'qrcode') return 'qr'
  return 'other'
}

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
  const method = normalizeCheckinMethod(
    meta && typeof meta === 'object' ? (meta as Record<string, unknown>).method : undefined,
  )

  // 进入/离开：优先用顶层 direction，兼容设备放在 meta.direction 里
  const metaDirection = meta && typeof meta === 'object' ? (meta as Record<string, unknown>).direction : undefined
  const rawDirection = body.direction === undefined || body.direction === null || body.direction === ''
    ? metaDirection
    : body.direction
  // 方向模式：in/out 为普通通行（门禁式）——每次识别都落记录，不查重、不限考勤时段；
  // sign 为签到模式——须在考勤时段内且同一时段只记录一次，落库方向记为「进入」。
  const signInMode = typeof rawDirection === 'string'
    && ['sign', 'signin', 'sign_in', '签到'].includes(rawDirection.trim().toLowerCase())
  const direction = signInMode ? 'in' : normalizeCheckinDirection(rawDirection)
  if (direction === undefined) {
    throw createError({ statusCode: 400, message: 'direction 只能是 in、out 或 sign（签到）' })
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

  // 签到模式的服务端时段校验与查重：不在考勤时段直接拒绝；
  // 同一设备 + 同一人员 + 同一时段只落一条。时段直接使用考勤表已有的全局时段设置。
  // 普通模式（in/out）不走该规则：重复扫描照常记录、任意时间都可通行（门禁处理）；
  // 卡片/PIN 等其它方式同样不参与该规则。
  if (method === 'face' && signInMode) {
    const slotWindow = attendanceSlotAt(occurredAt, settings.attendanceSlots)
    if (!slotWindow) {
      throw createError({
        statusCode: 422,
        message: '当前不在打卡时间段',
        data: {
          code: 'outside_attendance_slot',
          slots: settings.attendanceSlots.map(slot => ({
            key: slot.key,
            label: slot.label,
            startTime: attendanceSlotTime(slot.startMinute),
            endTime: attendanceSlotTime(slot.endMinute),
          })),
        },
      })
    }
    const existingRows = await db
      .select({
        id: tables.checkinEvents.id,
        direction: tables.checkinEvents.direction,
        occurredAt: tables.checkinEvents.occurredAt,
        meta: tables.checkinEvents.meta,
      })
      .from(tables.checkinEvents)
      .where(and(
        eq(tables.checkinEvents.deviceId, device.id),
        eq(tables.checkinEvents.personId, person.id),
        gte(tables.checkinEvents.occurredAt, slotWindow.start),
        lt(tables.checkinEvents.occurredAt, slotWindow.end),
      ))
      .orderBy(desc(tables.checkinEvents.occurredAt), desc(tables.checkinEvents.id))

    const duplicate = existingRows.find(row => (
      normalizeCheckinMethod(
        row.meta && typeof row.meta === 'object'
          ? (row.meta as Record<string, unknown>).method
          : undefined,
      ) === 'face'
    ))

    if (duplicate) {
      const message = `同一时间段请勿重复打卡（${slotWindow.slot.label} ${attendanceSlotTime(slotWindow.slot.startMinute)}-${attendanceSlotTime(slotWindow.slot.endMinute)}）`
      log.info('device.event.already_scanned', {
        device: device.publicId,
        personId: person.id,
        eventId: duplicate.id,
        slotKey: slotWindow.slot.key,
        slotLabel: slotWindow.slot.label,
        direction: direction ?? null,
      })
      return {
        ok: true,
        alreadyScanned: true,
        deduplicated: true,
        eventId: duplicate.id,
        direction: duplicate.direction ?? null,
        receivedAt: new Date(now).toISOString(),
        slot: {
          key: slotWindow.slot.key,
          label: slotWindow.slot.label,
          startTime: attendanceSlotTime(slotWindow.slot.startMinute),
          endTime: attendanceSlotTime(slotWindow.slot.endMinute),
        },
        message,
      }
    }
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

    // 联动触发只对新插入的事件做一次（幂等重放不重复触发，设计 §6.2）。
    // 触发失败绝不能影响打卡响应：engine 内部已兜底，这里再包一层。
    let unlock: Awaited<ReturnType<typeof triggerAutomation>>['unlock'] = null
    try {
      const automation = await triggerAutomation({
        type: 'access.verified',
        sourceDeviceId: device.id,
        personId: person.id,
        triggerRef: clientEventId || `event:${inserted[0].id}`,
        traceId: currentTrace()?.traceId,
        method,
        direction: direction ?? null,
        payload: {
          endpoint: 'events',
          method,
          direction,
          checkinEventId: inserted[0].id,
        },
      })
      unlock = automation.unlock
    } catch (err) {
      log.error('device.event.automation_failed', {
        device: device.publicId,
        personId: person.id,
        eventId: inserted[0].id,
        message: (err as Error)?.message,
      })
    }

    log.info('device.event.recorded', {
      device: device.publicId,
      eventId: inserted[0].id,
      personId: person.id,
      method,
      unlock: unlock?.status ?? null,
    })
    return {
      ok: true,
      eventId: inserted[0].id,
      deduplicated: false,
      alreadyScanned: false,
      direction,
      receivedAt: new Date(now).toISOString(),
      // 刷卡/PIN 终端也走同一套开锁确认；没配联动时不返回该字段
      ...(unlock ? { unlock } : {}),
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
    alreadyScanned: false,
    direction: existing[0]?.direction ?? null,
    receivedAt: new Date(now).toISOString(),
  }
})
