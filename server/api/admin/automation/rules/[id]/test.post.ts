import { eq } from 'drizzle-orm'
import type { AutomationRule } from '~~/shared/automation'
import { matchRules } from '~~/server/utils/automation/matcher'
import { loadRuleView } from '../index.get'

const TRIGGER_TYPES = [
  'face.verified',
  'face.rejected',
  'access.verified',
  'door.opened',
  'door.closed',
  'door.held',
  'device.online',
  'device.offline',
  'schedule.tick',
  'manual',
]

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) {
    throw createError({ statusCode: 400, message: `${field} 需为 ${min}-${max} 的整数` })
  }
  return n
}

/**
 * 试运行（设计 §10.1）：只调用纯函数匹配器，不建 run、不投递任何指令。
 *
 * 请求体：{ type, personId?, deviceId? }
 * - type：样例事件类型，必填
 * - personId：person.match 条件会用它查部门/标签；不传时按 fail-closed 处理
 * - deviceId：样例事件来源设备；不传时用规则的触发终端
 */
export default defineEventHandler(async (event) => {
  await requireAdmin(event)
  const id = requireIntParam(event, 'id')
  const body = await readObjectBody(event)

  const type = String(body.type ?? '')
  if (!TRIGGER_TYPES.includes(type)) {
    throw createError({ statusCode: 400, message: `样例事件 type 非法：${type || '空'}` })
  }

  const personId = optionalInt(body.personId, 'personId', 1, Number.MAX_SAFE_INTEGER)
  const sampleDeviceId = optionalInt(body.deviceId, 'deviceId', 1, Number.MAX_SAFE_INTEGER)

  const ruleView = await loadRuleView(id)
  if (!ruleView) {
    throw createError({ statusCode: 404, message: '联动规则不存在' })
  }

  let person: { id: number, department?: string | null, tags?: string[] } | null = null
  if (personId !== undefined) {
    const rows = await db
      .select({
        id: tables.persons.id,
        department: tables.persons.department,
        meta: tables.persons.meta,
      })
      .from(tables.persons)
      .where(eq(tables.persons.id, personId))
      .limit(1)

    if (!rows[0]) {
      throw createError({ statusCode: 400, message: '样例人员不存在' })
    }

    const tags = Array.isArray((rows[0].meta as Record<string, unknown> | null)?.tags)
      ? ((rows[0].meta as Record<string, unknown>).tags as unknown[]).filter(tag => typeof tag === 'string') as string[]
      : undefined

    person = {
      id: rows[0].id,
      department: rows[0].department ?? null,
      tags,
    }
  }

  if (sampleDeviceId !== undefined) {
    const rows = await db
      .select({ id: tables.devices.id })
      .from(tables.devices)
      .where(eq(tables.devices.id, sampleDeviceId))
      .limit(1)
    if (!rows[0]) {
      throw createError({ statusCode: 400, message: '样例设备不存在' })
    }
  }

  let defaultTz = 'Asia/Shanghai'
  if (ruleView.siteId !== null) {
    const sites = await db
      .select({ timezone: tables.sites.timezone })
      .from(tables.sites)
      .where(eq(tables.sites.id, ruleView.siteId))
      .limit(1)
    if (sites[0]?.timezone) defaultTz = sites[0].timezone
  }

  const receivedAt = new Date()
  const sourceDeviceId = sampleDeviceId
    ?? Number(ruleView.trigger.params?.terminalDeviceId)
    ?? null

  const sampleEvent = {
    type,
    sourceDeviceId: Number.isInteger(sourceDeviceId) ? sourceDeviceId : null,
    personId: personId ?? null,
    receivedAt,
  }

  // 停用规则也允许试运行：按启用状态模拟，结果里明确标注
  const simulatedRule: AutomationRule = { ...ruleView, enabled: true }

  let result: ReturnType<typeof matchRules>
  try {
    result = matchRules({
      trigger: sampleEvent as any,
      rules: [simulatedRule] as any,
      person,
      defaultTz,
    })
  } catch (err) {
    log.error('admin.automation.rule.test_failed', {
      ruleId: id,
      type,
      message: (err as Error).message,
    })
    throw createError({ statusCode: 500, message: '试运行失败：匹配器返回异常' })
  }

  const reasonRow = result.reasons?.find(item => item.ruleId === id)
  const matched = result.matched.some(item => item.id === id)

  return {
    dryRun: true,
    matched,
    reason: reasonRow?.reason ?? (matched ? 'matched' : 'not_matched'),
    plan: matched
      ? ruleView.actions.map(action => ({
        type: action.type,
        deviceId: action.deviceId ?? null,
        deviceName: action.deviceName,
        params: action.params ?? null,
        delayMs: action.delayMs ?? 0,
        timeoutMs: action.timeoutMs ?? 2000,
      }))
      : [],
    rule: {
      id: ruleView.id,
      name: ruleView.name,
      enabled: ruleView.enabled,
      trigger: ruleView.trigger,
      conditions: ruleView.conditions,
    },
    event: {
      type,
      sourceDeviceId: Number.isInteger(sourceDeviceId) ? sourceDeviceId : null,
      personId: personId ?? null,
      receivedAt: receivedAt.toISOString(),
    },
    note: ruleView.enabled ? null : '规则当前已停用；试运行按启用状态模拟，不会落库或投递',
  }
})
