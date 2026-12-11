import { asc, eq } from 'drizzle-orm'

/** 运行详情：触发、规则快照、每个动作的投递/ack/错误（设计 §10.1） */
export default defineEventHandler(async (event) => {
  await requireAdmin(event)
  const id = requireIntParam(event, 'id')

  const rows = await db
    .select({
      run: tables.automationRuns,
      ruleName: tables.automationRules.name,
      ruleEnabledColumn: tables.automationRules.enabled,
      sourceDeviceName: tables.devices.name,
      sourceDevicePublicId: tables.devices.publicId,
    })
    .from(tables.automationRuns)
    .leftJoin(tables.automationRules, eq(tables.automationRuns.ruleId, tables.automationRules.id))
    .leftJoin(tables.devices, eq(tables.automationRuns.sourceDeviceId, tables.devices.id))
    .where(eq(tables.automationRuns.id, id))
    .limit(1)

  const row = rows[0]
  if (!row) {
    throw createError({ statusCode: 404, message: '运行记录不存在' })
  }

  const actions = await db
    .select({
      action: tables.automationRunActions,
      deviceName: tables.devices.name,
      devicePublicId: tables.devices.publicId,
      deviceKind: tables.devices.kind,
    })
    .from(tables.automationRunActions)
    .leftJoin(tables.devices, eq(tables.automationRunActions.deviceId, tables.devices.id))
    .where(eq(tables.automationRunActions.runId, id))
    .orderBy(asc(tables.automationRunActions.seq))

  const { run } = row

  return {
    run: {
      id: run.id,
      ruleId: run.ruleId,
      ruleName: row.ruleName ?? (run.triggerType === 'manual' ? '手动动作' : null),
      ruleEnabled: row.ruleEnabledColumn === null || row.ruleEnabledColumn === undefined
        ? null
        : Boolean(row.ruleEnabledColumn),
      ruleVersion: run.ruleVersion,
      ruleSnapshot: run.ruleSnapshot ?? null,
      dedupeKey: run.dedupeKey,
      triggerType: run.triggerType,
      triggerRef: run.triggerRef,
      sourceDeviceId: run.sourceDeviceId,
      sourceDeviceName: row.sourceDeviceName ?? null,
      sourceDevicePublicId: row.sourceDevicePublicId ?? null,
      personId: run.personId,
      status: run.status,
      reason: run.reason,
      traceId: run.traceId,
      payload: run.payload ?? null,
      startedAt: toIso(run.startedAt),
      finishedAt: toIso(run.finishedAt),
      latencyMs: run.latencyMs,
      createdAt: toIso(run.createdAt),
      actions: actions
        .sort((a, b) => Number(a.action.seq) - Number(b.action.seq))
        .map(({ action, deviceName, devicePublicId, deviceKind }) => ({
          id: action.id,
          seq: action.seq,
          actionId: action.actionId,
          deviceId: action.deviceId,
          deviceName: deviceName ?? null,
          devicePublicId: devicePublicId ?? null,
          deviceKind: deviceKind ?? null,
          type: action.type,
          params: action.params ?? null,
          status: action.status,
          attempts: action.attempts,
          error: action.error,
          dispatchedAt: toIso(action.dispatchedAt),
          ackedAt: toIso(action.ackedAt),
          expiresAt: toIso(action.expiresAt),
        })),
    },
  }
})
