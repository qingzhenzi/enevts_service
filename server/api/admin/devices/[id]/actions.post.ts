import { eq } from 'drizzle-orm'
import type { AutomationActionParams, AutomationActionType, DeviceKind } from '~~/shared/automation'
import { canDispatchAction, isManualActionSupported } from '~~/server/utils/automation/capabilities'
import { executeManualAction } from '~~/server/utils/automation/engine'

/**
 * 后台手动控制（设计 §10.1、§11）。
 *
 * - requireAdmin；door.hold 仅 superadmin
 * - reason 必填（审计用），前端二次确认
 * - 同步等待设备 ack；门锁失败时如实返回 unlock 状态，绝不改写
 * - core 的 executeManualAction 负责写 automation_runs / automation_run_actions / device_commands
 * - 本路由补审计：结构化日志 + deviceActivities
 */
function bad(message: string): never {
  throw createError({ statusCode: 400, message })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) bad(`${field} 需为 ${min}-${max} 的整数`)
  return n
}

/** 手动动作的参数校验：与规则保存保持同一套硬约束 */
function normalizeParams(type: AutomationActionType, raw: unknown): AutomationActionParams {
  const params: AutomationActionParams = isPlainObject(raw) ? { ...raw } as AutomationActionParams : {}

  if (type === 'door.unlock') {
    params.durationMs = optionalInt(params.durationMs, 'durationMs', 300, 10_000) ?? 3000
  } else if (type === 'door.hold') {
    params.durationMs = optionalInt(params.durationMs, 'durationMs', 300, 3_600_000) ?? 60_000
  } else if (type === 'lamp.set') {
    if (params.brightness !== undefined) {
      params.brightness = optionalInt(params.brightness, 'brightness', 0, 100)
    }
    if (params.on !== undefined && typeof params.on !== 'boolean') bad('on 必须是布尔值')
  } else if (type === 'speaker.tts') {
    const text = typeof params.text === 'string' ? params.text.trim() : ''
    if (!text) bad('speaker.tts 需要非空的 text')
    if (text.length > 200) bad('speaker.tts 的 text 不能超过 200 字')
    params.text = text
    if (params.volume !== undefined) params.volume = optionalInt(params.volume, 'volume', 0, 100)
  } else if (type === 'speaker.play') {
    const soundId = typeof params.soundId === 'string' ? params.soundId.trim() : ''
    if (!soundId) bad('speaker.play 需要非空的 soundId')
    params.soundId = soundId
  } else if (type === 'display.show') {
    const templateId = typeof params.templateId === 'string' ? params.templateId.trim() : ''
    if (!templateId) bad('display.show 需要非空的 templateId')
    params.templateId = templateId
  }

  return params
}

export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const deviceId = requireIntParam(event, 'id')
  const body = await readObjectBody(event)

  const type = String(body.type ?? '') as AutomationActionType
  if (!isManualActionSupported(type)) {
    throw createError({ statusCode: 400, message: `不支持的手动动作：${String(body.type ?? '')}` })
  }

  const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
  if (!reason) bad('reason 必填：请写清手动操作原因（审计用）')
  if (reason.length > 200) bad('reason 不能超过 200 个字符')

  if (type === 'door.hold' && admin.role !== 'superadmin') {
    throw createError({ statusCode: 403, message: 'door.hold 仅超级管理员可执行' })
  }

  // 手动开锁/常开属高风险操作，按管理员限流（设计 §11）
  enforceRateLimit(event, {
    key: `manual-action:${admin.dbId}`,
    capacity: 30,
    refillPerSec: 30 / 60,
  })

  const rows = await db
    .select()
    .from(tables.devices)
    .where(eq(tables.devices.id, deviceId))
    .limit(1)

  const device = rows[0]
  if (!device) {
    throw createError({ statusCode: 404, message: '设备不存在' })
  }
  if (device.status !== 'active') {
    bad(`设备已停用：${device.name}`)
  }
  if (!canDispatchAction({
    id: device.id,
    kind: (device.kind ?? 'terminal') as DeviceKind,
    capabilities: device.capabilities ?? null,
    status: device.status,
  }, type)) {
    bad(`设备「${device.name}」（${device.kind ?? 'terminal'}）不支持动作 ${type}`)
  }

  const params = normalizeParams(type, body.params)
  const traceId = currentTrace()?.traceId

  let result: Awaited<ReturnType<typeof executeManualAction>>
  try {
    result = await executeManualAction({
      deviceId,
      type,
      params,
      actorId: admin.dbId,
      reason,
      traceId,
    })
  } catch (err) {
    log.error('admin.automation.manual_action.failed', {
      by: admin.dbId,
      deviceId,
      type,
      reason,
      message: (err as Error).message,
    })
    throw err
  }

  await recordDeviceActivity(deviceId, 'manual_action', admin.dbId, {
    type,
    reason,
    runId: result.runId,
    actionId: result.actionId,
    status: result.status,
    actionStatus: result.actionStatus,
    unlockStatus: result.unlock?.status ?? null,
    params: params as Record<string, unknown>,
  })

  log.info('admin.automation.manual_action', {
    by: admin.dbId,
    deviceId,
    deviceName: device.name,
    type,
    reason,
    runId: result.runId,
    actionId: result.actionId,
    status: result.status,
    actionStatus: result.actionStatus,
    unlockStatus: result.unlock?.status ?? null,
    traceId,
  })

  event.context.audit = {
    meta: {
      type,
      reason,
      runId: result.runId,
      actionId: result.actionId,
      status: result.status,
      actionStatus: result.actionStatus,
      unlockStatus: result.unlock?.status ?? null,
    },
  }

  return {
    device: { id: device.id, name: device.name, kind: device.kind },
    runId: result.runId,
    actionId: result.actionId,
    status: result.status,
    actionStatus: result.actionStatus,
    unlock: result.unlock,
    reason: result.reason ?? null,
  }
})
