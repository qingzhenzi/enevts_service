import { and, asc, desc, eq, gte, inArray, lte, or, sql } from 'drizzle-orm'

/**
 * 运行记录列表（设计 §10.1）。
 * 支持 status / ruleId / deviceId / from / to。
 * deviceId 同时匹配来源设备和动作目标设备（手动动作的 sourceDeviceId 为 null）。
 */
export default defineEventHandler(async (event) => {
  await requireAdmin(event)

  const query = getQuery(event)
  const { limit, offset } = parsePagination(event)
  const conditions: any[] = []

  if (query.status !== undefined && query.status !== '') {
    const status = String(query.status)
    const allowed = ['queued', 'running', 'succeeded', 'partial', 'failed', 'skipped', 'expired']
    if (!allowed.includes(status)) {
      throw createError({ statusCode: 400, message: 'status 非法' })
    }
    conditions.push(eq(tables.automationRuns.status, status))
  }

  if (query.ruleId !== undefined && query.ruleId !== '') {
    const ruleId = Number(query.ruleId)
    if (!Number.isInteger(ruleId) || ruleId <= 0) {
      throw createError({ statusCode: 400, message: 'ruleId 无效' })
    }
    conditions.push(eq(tables.automationRuns.ruleId, ruleId))
  }

  if (query.deviceId !== undefined && query.deviceId !== '') {
    const deviceId = Number(query.deviceId)
    if (!Number.isInteger(deviceId) || deviceId <= 0) {
      throw createError({ statusCode: 400, message: 'deviceId 无效' })
    }
    // 来源设备命中，或该 run 的任一动作目标命中（手动动作的 sourceDeviceId 为 null）
    const actionRuns = await db
      .select({ runId: tables.automationRunActions.runId })
      .from(tables.automationRunActions)
      .where(eq(tables.automationRunActions.deviceId, deviceId))
    const runIdsByAction = [...new Set(actionRuns.map(row => row.runId))]
    conditions.push(runIdsByAction.length
      ? or(
        eq(tables.automationRuns.sourceDeviceId, deviceId),
        inArray(tables.automationRuns.id, runIdsByAction),
      )
      : eq(tables.automationRuns.sourceDeviceId, deviceId))
  }

  if (query.from !== undefined && query.from !== '') {
    conditions.push(gte(tables.automationRuns.createdAt, parseUtcDate(query.from, 'from')))
  }
  if (query.to !== undefined && query.to !== '') {
    conditions.push(lte(tables.automationRuns.createdAt, parseUtcDate(query.to, 'to')))
  }

  const where = conditions.length ? and(...conditions) : undefined

  const rows = await db
    .select({
      run: tables.automationRuns,
      ruleName: tables.automationRules.name,
      sourceDeviceName: tables.devices.name,
    })
    .from(tables.automationRuns)
    .leftJoin(tables.automationRules, eq(tables.automationRuns.ruleId, tables.automationRules.id))
    .leftJoin(tables.devices, eq(tables.automationRuns.sourceDeviceId, tables.devices.id))
    .where(where)
    .orderBy(desc(tables.automationRuns.createdAt))
    .limit(limit)
    .offset(offset)

  const counted = await db
    .select({ count: sql<number>`count(*)` })
    .from(tables.automationRuns)
    .where(where)

  // 动作目标设备名：列表只展示简要信息，详情里再展开每个动作
  const runIds = rows.map(row => row.run.id)
  const actionRows = runIds.length
    ? await db
      .select({
        runId: tables.automationRunActions.runId,
        deviceId: tables.automationRunActions.deviceId,
        type: tables.automationRunActions.type,
        status: tables.automationRunActions.status,
        deviceName: tables.devices.name,
      })
      .from(tables.automationRunActions)
      .leftJoin(tables.devices, eq(tables.automationRunActions.deviceId, tables.devices.id))
      .where(inArray(tables.automationRunActions.runId, runIds))
      .orderBy(asc(tables.automationRunActions.runId), asc(tables.automationRunActions.seq))
    : []

  const actionsByRun = new Map<number, typeof actionRows>()
  for (const row of actionRows) {
    const list = actionsByRun.get(row.runId) ?? []
    list.push(row)
    actionsByRun.set(row.runId, list)
  }

  const items = rows.map(({ run, ruleName, sourceDeviceName }) => ({
    id: run.id,
    ruleId: run.ruleId,
    ruleName: ruleName ?? (run.triggerType === 'manual' ? '手动动作' : null),
    ruleVersion: run.ruleVersion,
    triggerType: run.triggerType,
    triggerRef: run.triggerRef,
    sourceDeviceId: run.sourceDeviceId,
    sourceDeviceName: sourceDeviceName ?? null,
    personId: run.personId,
    status: run.status,
    reason: run.reason,
    traceId: run.traceId,
    startedAt: toIso(run.startedAt),
    finishedAt: toIso(run.finishedAt),
    latencyMs: run.latencyMs,
    createdAt: toIso(run.createdAt),
    actions: (actionsByRun.get(run.id) ?? []).map(action => ({
      deviceId: action.deviceId,
      deviceName: action.deviceName ?? null,
      type: action.type,
      status: action.status,
    })),
  }))

  return {
    items,
    total: Number(counted[0]?.count ?? 0),
    limit,
    offset,
  }
})
