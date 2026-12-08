import { and, eq, isNull } from 'drizzle-orm'

const SESSION_TOUCH_INTERVAL_MS = 30_000

/** 设备操作记录：创建、启停、凭据重置、令牌吊销 */
export async function recordDeviceActivity(
  deviceId: number,
  type: string,
  actorId?: number | null,
  meta?: Record<string, unknown> | null,
) {
  await db.insert(tables.deviceActivities).values({
    deviceId,
    type,
    actorId: actorId ?? null,
    createdAt: new Date(),
    meta: meta ?? null,
  })
}

/** 关闭设备当前打开的在线会话 */
export async function closeOpenDeviceSessions(
  deviceId: number,
  reason: 'disabled' | 'credentials_rotated',
) {
  await db
    .update(tables.deviceSessions)
    .set({ endedAt: new Date(), closeReason: reason })
    .where(and(
      eq(tables.deviceSessions.deviceId, deviceId),
      isNull(tables.deviceSessions.endedAt),
    ))
}

/**
 * 每个认证通过的设备请求算一次"在线"。
 * 没有打开的会话就开一段新的；写库做 30 秒节流。
 */
export async function touchDeviceSession(
  device: { id: number, heartbeatIntervalSec?: number | null },
  ip: string | null,
) {
  const now = new Date()

  const open = await db
    .select()
    .from(tables.deviceSessions)
    .where(and(
      eq(tables.deviceSessions.deviceId, device.id),
      isNull(tables.deviceSessions.endedAt),
    ))
    .limit(1)

  const session = open[0]

  if (session) {
    const lastSeen = new Date(session.lastSeenAt).getTime()
    if (now.getTime() - lastSeen < SESSION_TOUCH_INTERVAL_MS && (!ip || ip === session.sourceIp)) return

    await db
      .update(tables.deviceSessions)
      .set({ lastSeenAt: now, sourceIp: ip ?? session.sourceIp ?? null })
      .where(eq(tables.deviceSessions.id, session.id))
    return
  }

  await db.insert(tables.deviceSessions).values({
    deviceId: device.id,
    startedAt: now,
    lastSeenAt: now,
    sourceIp: ip,
  })
}

/**
 * 把超时会话收尾：超过 2.5 × 心跳间隔没消息就视为离线，
 * 结束时间记为"最后一次心跳 + 阈值"，而不是扫描时刻。
 */
export async function sweepStaleDeviceSessions(deviceId?: number) {
  const conditions = [isNull(tables.deviceSessions.endedAt)]
  if (deviceId) conditions.push(eq(tables.deviceSessions.deviceId, deviceId))

  const rows = await db
    .select({
      session: tables.deviceSessions,
      heartbeatIntervalSec: tables.devices.heartbeatIntervalSec,
    })
    .from(tables.deviceSessions)
    .innerJoin(tables.devices, eq(tables.deviceSessions.deviceId, tables.devices.id))
    .where(and(...conditions))

  const now = Date.now()
  let closed = 0

  for (const row of rows) {
    const interval = (Number(row.heartbeatIntervalSec) || 60) * 1000
    const lastSeen = new Date(row.session.lastSeenAt).getTime()
    if (now - lastSeen <= interval * 2.5) continue

    await db
      .update(tables.deviceSessions)
      .set({
        endedAt: new Date(lastSeen + interval * 2.5),
        closeReason: 'timeout',
      })
      .where(eq(tables.deviceSessions.id, row.session.id))
    closed += 1
  }

  return closed
}
