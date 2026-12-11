import { and, desc, eq, gte, lte } from 'drizzle-orm'
import { db, tables } from './db'
import type { AttendanceEventRow } from '../../shared/attendance'

export * from '../../shared/attendance'

/** 单次查询最多拉取的事件数，超过后界面会提示结果被截断 */
export const ATTENDANCE_EVENT_LIMIT = 20_000

export interface AttendanceQuery {
  from: Date
  to: Date
  deviceId?: number
  personId?: number
  direction?: 'in' | 'out'
  limit?: number
  includeMeta?: boolean
}

/**
 * 按时间和可选维度读取打卡事件。
 * 默认不读取 meta：分析接口只需要时间/方向，meta 可能很大。
 */
export async function queryAttendanceEvents(options: AttendanceQuery): Promise<AttendanceEventRow[]> {
  const conditions: any[] = [
    gte(tables.checkinEvents.occurredAt, options.from),
    lte(tables.checkinEvents.occurredAt, options.to),
  ]

  if (options.deviceId && options.deviceId > 0) {
    conditions.push(eq(tables.checkinEvents.deviceId, options.deviceId))
  }
  if (options.personId && options.personId > 0) {
    conditions.push(eq(tables.checkinEvents.personId, options.personId))
  }
  if (options.direction === 'in' || options.direction === 'out') {
    conditions.push(eq(tables.checkinEvents.direction, options.direction))
  }

  const columns: Record<string, any> = {
    id: tables.checkinEvents.id,
    occurredAt: tables.checkinEvents.occurredAt,
    direction: tables.checkinEvents.direction,
    personId: tables.checkinEvents.personId,
    personUid: tables.persons.uid,
    personName: tables.persons.name,
    personDepartment: tables.persons.department,
    deviceId: tables.checkinEvents.deviceId,
    deviceName: tables.devices.name,
    devicePublicId: tables.devices.publicId,
    clientEventId: tables.checkinEvents.clientEventId,
    sourceIp: tables.checkinEvents.sourceIp,
  }
  if (options.includeMeta) columns.meta = tables.checkinEvents.meta

  const limit = Math.min(Math.max(options.limit ?? ATTENDANCE_EVENT_LIMIT, 1), ATTENDANCE_EVENT_LIMIT)

  const rows = await db
    .select(columns)
    .from(tables.checkinEvents)
    .innerJoin(tables.devices, eq(tables.checkinEvents.deviceId, tables.devices.id))
    .innerJoin(tables.persons, eq(tables.checkinEvents.personId, tables.persons.id))
    .where(and(...conditions))
    .orderBy(desc(tables.checkinEvents.occurredAt), desc(tables.checkinEvents.id))
    .limit(limit)

  return rows.map((row: any) => ({
    ...row,
    meta: row.meta ?? null,
  })) as AttendanceEventRow[]
}
