import { eq, inArray } from 'drizzle-orm'
import type {
  AutomationAction,
  AutomationActionParams,
  AutomationActionType,
  AutomationCondition,
  AutomationConditionType,
  AutomationTrigger,
  AutomationTriggerType,
  DeviceKind,
} from '~~/shared/automation'
import { DEVICE_CAPABILITIES_BY_KIND, POSITIVE_TRIGGER_TYPES } from '~~/server/utils/automation/capabilities'
import { loadRuleView, type AutomationRuleView } from './index.get'

const TRIGGER_TYPES: AutomationTriggerType[] = [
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

const CONDITION_TYPES: AutomationConditionType[] = ['time.window', 'person.match', 'direction', 'device.state']

/** P0 允许保存到规则里的动作；webhook.post / relay.pulse 属后续阶段（设计 §5.3、§6.6） */
const RULE_ACTION_TYPES: AutomationActionType[] = [
  'door.unlock',
  'door.hold',
  'lamp.on',
  'lamp.off',
  'lamp.toggle',
  'lamp.set',
  'speaker.tts',
  'speaker.play',
  'display.show',
]

const MAX_ACTIONS = 8
const DOOR_UNLOCK_MIN_MS = 300
const DOOR_UNLOCK_MAX_MS = 10_000
const DOOR_HOLD_MAX_MS = 3_600_000
const COOLDOWN_MAX_MS = 3_600_000
const MAX_DELAY_MS = 60_000

type Json = Record<string, unknown>

export interface RuleInput {
  siteId: number | null
  name: string
  enabled: boolean
  priority: number
  trigger: AutomationTrigger
  conditions: AutomationCondition[]
  actions: AutomationAction[]
  cooldownMs: number
  maxRunsPerDay: number | null
  stopOnError: boolean
}

function bad(message: string): never {
  throw createError({ statusCode: 400, message })
}

function isPlainObject(value: unknown): value is Json {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function requireObject(value: unknown, field: string, fallback?: Json): Json {
  if (value === undefined || value === null) {
    if (fallback) return fallback
    bad(`${field} 必须是对象`)
  }
  if (!isPlainObject(value)) bad(`${field} 必须是对象`)
  return value
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) bad(`${field} 需为 ${min}-${max} 的整数`)
  return n
}

function intOrFallback(value: unknown, field: string, min: number, max: number, fallback: number) {
  return optionalInt(value, field, min, max) ?? fallback
}

function booleanOrFallback(value: unknown, field: string, fallback: boolean) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') bad(`${field} 必须是布尔值`)
  return value
}

function normalizeTrigger(raw: unknown): { trigger: AutomationTrigger, terminalDeviceId: number | null } {
  const trigger = requireObject(raw, 'trigger')
  const type = String(trigger.type ?? '') as AutomationTriggerType
  if (!TRIGGER_TYPES.includes(type)) {
    bad(`trigger.type 非法：${String(trigger.type ?? '')}`)
  }

  const params = trigger.params === undefined || trigger.params === null
    ? {}
    : requireObject(trigger.params, 'trigger.params')

  const terminalDeviceId = optionalInt(params.terminalDeviceId, 'trigger.params.terminalDeviceId', 1, Number.MAX_SAFE_INTEGER) ?? null

  if (params.days !== undefined && !Array.isArray(params.days)) bad('trigger.params.days 必须是数组')

  return {
    trigger: {
      type,
      ...(Object.keys(params).length ? { params: params as unknown as AutomationTrigger['params'] } : {}),
    },
    terminalDeviceId,
  }
}

function normalizeConditions(raw: unknown): AutomationCondition[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) bad('conditions 必须是数组')
  if (raw.length > 20) bad('conditions 最多 20 个')

  return raw.map((item, index) => {
    if (!isPlainObject(item)) bad(`conditions[${index}] 必须是对象`)
    const type = String(item.type ?? '') as AutomationConditionType
    if (!CONDITION_TYPES.includes(type)) bad(`conditions[${index}].type 非法`)
    const params = item.params === undefined || item.params === null
      ? {}
      : requireObject(item.params, `conditions[${index}].params`)

    if (type === 'time.window') {
      for (const key of ['from', 'to'] as const) {
        if (params[key] !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(params[key]))) {
          bad(`conditions[${index}].params.${key} 需为 HH:mm`)
        }
      }
      if (params.days !== undefined) {
        if (!Array.isArray(params.days) || params.days.some(day => !Number.isInteger(day) || day < 0 || day > 6)) {
          bad(`conditions[${index}].params.days 需为 0-6 的数组`)
        }
      }
    }

    return {
      type,
      ...(Object.keys(params).length ? { params: params as unknown as AutomationCondition['params'] } : {}),
    }
  })
}

function deviceCapabilities(device: Record<string, any>): string[] {
  const declared = Array.isArray(device.capabilities) ? device.capabilities.filter(item => typeof item === 'string') : []
  if (declared.length) return declared
  return DEVICE_CAPABILITIES_BY_KIND[(device.kind ?? 'terminal') as DeviceKind] ?? []
}

function normalizeParams(raw: unknown, index: number): Json {
  if (raw === undefined || raw === null) return {}
  return requireObject(raw, `actions[${index}].params`)
}

function normalizeActions(raw: unknown): AutomationAction[] {
  if (!Array.isArray(raw)) bad('actions 必须是数组')
  if (raw.length < 1 || raw.length > MAX_ACTIONS) {
    bad(`actions 数量需为 1-${MAX_ACTIONS} 个`)
  }

  return raw.map((item, index) => {
    if (!isPlainObject(item)) bad(`actions[${index}] 必须是对象`)

    const type = String(item.type ?? '') as AutomationActionType
    if (!RULE_ACTION_TYPES.includes(type)) {
      bad(`actions[${index}].type 非法或不支持：${String(item.type ?? '')}`)
    }

    const params = normalizeParams(item.params, index)
    const delayMs = intOrFallback(item.delayMs, `actions[${index}].delayMs`, 0, MAX_DELAY_MS, 0)
    const timeoutMs = intOrFallback(item.timeoutMs, `actions[${index}].timeoutMs`, 100, MAX_DELAY_MS, type.startsWith('door.') ? 5000 : 2000)
    const retries = intOrFallback(item.retries, `actions[${index}].retries`, 0, 3, 1)

    const deviceId = optionalInt(item.deviceId, `actions[${index}].deviceId`, 1, Number.MAX_SAFE_INTEGER)
    if (deviceId === undefined) bad(`actions[${index}].deviceId 必填`)

    if (type === 'door.unlock' || type === 'door.hold') {
      const min = DOOR_UNLOCK_MIN_MS
      const max = type === 'door.unlock' ? DOOR_UNLOCK_MAX_MS : DOOR_HOLD_MAX_MS
      const fallback = type === 'door.unlock' ? 3000 : 60_000
      params.durationMs = intOrFallback(params.durationMs, `actions[${index}].params.durationMs`, min, max, fallback)
    }

    if (type === 'lamp.set') {
      if (params.brightness !== undefined) {
        params.brightness = optionalInt(params.brightness, `actions[${index}].params.brightness`, 0, 100)
      }
      if (params.on !== undefined && typeof params.on !== 'boolean') {
        bad(`actions[${index}].params.on 必须是布尔值`)
      }
    }

    if (type === 'speaker.tts') {
      const text = typeof params.text === 'string' ? params.text.trim() : ''
      if (!text) bad(`actions[${index}].params.text 不能为空`)
      if (text.length > 200) bad(`actions[${index}].params.text 不能超过 200 字`)
      params.text = text
      if (params.volume !== undefined) {
        params.volume = optionalInt(params.volume, `actions[${index}].params.volume`, 0, 100)
      }
    }

    if (type === 'speaker.play') {
      const soundId = typeof params.soundId === 'string' ? params.soundId.trim() : ''
      if (!soundId) bad(`actions[${index}].params.soundId 不能为空`)
      params.soundId = soundId
    }

    if (type === 'display.show') {
      const templateId = typeof params.templateId === 'string' ? params.templateId.trim() : ''
      if (!templateId) bad(`actions[${index}].params.templateId 不能为空`)
      params.templateId = templateId
      if (params.text !== undefined && typeof params.text !== 'string') {
        bad(`actions[${index}].params.text 必须是字符串`)
      }
    }

    const action: AutomationAction = {
      type,
      params: params as unknown as AutomationActionParams,
      delayMs,
      timeoutMs,
      retries,
      deviceId,
    }
    return action
  })
}

async function loadDevices(ids: number[]) {
  if (!ids.length) return new Map<number, Record<string, any>>()
  const rows = await db
    .select()
    .from(tables.devices)
    .where(inArray(tables.devices.id, [...new Set(ids)]))

  return new Map(rows.map(row => [row.id, row]))
}

function checkDevice(device: Record<string, any> | undefined, label: string) {
  if (!device) bad(`${label}不存在`)
  if (device.status !== 'active') bad(`${label}已停用：${device.name}`)
  return device
}

/**
 * POST/PATCH 共用：合并 base（PATCH 的现有规则）后做完整校验。
 * 任何一条不满足都 400，绝不让“门常开/越权”的配置落库。
 */
export async function normalizeRuleInput(
  body: Json,
  admin: AppUser,
  base?: AutomationRuleView | null,
): Promise<RuleInput> {
  const name = typeof body.name === 'string'
    ? body.name.trim()
    : (base?.name ?? '').trim()
  if (!name) bad('name 不能为空')
  if (name.length > 64) bad('name 不能超过 64 个字符')

  let siteId = base?.siteId ?? null
  if ('siteId' in body) {
    if (body.siteId === null || body.siteId === '') {
      siteId = null
    } else {
      const parsed = Number(body.siteId)
      if (!Number.isInteger(parsed) || parsed <= 0) bad('siteId 无效')
      siteId = parsed
    }
  }

  if (siteId !== null) {
    const sites = await db
      .select({ id: tables.sites.id })
      .from(tables.sites)
      .where(eq(tables.sites.id, siteId))
      .limit(1)
    if (!sites[0]) bad('siteId 不存在')
  }

  const enabled = booleanOrFallback(body.enabled, 'enabled', base?.enabled ?? true)
  const stopOnError = booleanOrFallback(body.stopOnError, 'stopOnError', base?.stopOnError ?? false)
  const priority = intOrFallback(body.priority, 'priority', -10_000, 10_000, base?.priority ?? 100)
  const cooldownMs = intOrFallback(body.cooldownMs, 'cooldownMs', 0, COOLDOWN_MAX_MS, base?.cooldownMs ?? 0)

  let maxRunsPerDay = base?.maxRunsPerDay ?? null
  if ('maxRunsPerDay' in body) {
    if (body.maxRunsPerDay === null || body.maxRunsPerDay === '') {
      maxRunsPerDay = null
    } else {
      maxRunsPerDay = optionalInt(body.maxRunsPerDay, 'maxRunsPerDay', 1, 1_000_000) ?? null
    }
  }

  const triggerSource = 'trigger' in body ? body.trigger : base?.trigger
  if (triggerSource === undefined || triggerSource === null) bad('trigger 必填')
  const { trigger, terminalDeviceId } = normalizeTrigger(triggerSource)

  const conditionsSource = 'conditions' in body ? body.conditions : (base?.conditions ?? [])
  const conditions = normalizeConditions(conditionsSource)

  const actionsSource = 'actions' in body ? body.actions : (base?.actions ?? [])
  if (!Array.isArray(actionsSource)) bad('actions 必须是数组')
  // PATCH 合并时 base 的 actions 带 deviceName，这里只取动作本体
  const actions = normalizeActions(
    actionsSource.map((action: any) => {
      if (!action || typeof action !== 'object') return action
      const { deviceName: _deviceName, ...rest } = action
      return rest
    }),
  )

  // ---- 设备存在性 / 启停 / 能力 / 站点一致性 ----
  const actionDeviceIds = actions
    .map(action => action.deviceId)
    .filter((id): id is number => typeof id === 'number')
  const devices = await loadDevices([
    ...actionDeviceIds,
    ...(terminalDeviceId ? [terminalDeviceId] : []),
  ])

  if (terminalDeviceId !== null) {
    const terminal = checkDevice(devices.get(terminalDeviceId), '触发设备')
    if ((terminal.kind ?? 'terminal') !== 'terminal') {
      bad('触发设备必须是识别终端（kind=terminal）')
    }
    if (siteId !== null && terminal.siteId !== null && terminal.siteId !== siteId) {
      bad('触发设备与规则不在同一站点')
    }
  }

  const hasDoorAction = actions.some(action => action.type === 'door.unlock' || action.type === 'door.hold')
  if (hasDoorAction && !(POSITIVE_TRIGGER_TYPES as readonly string[]).includes(trigger.type)) {
    bad('door.unlock / door.hold 只能绑定 face.verified、access.verified 或 manual 触发')
  }

  for (const [index, action] of actions.entries()) {
    const device = checkDevice(devices.get(action.deviceId as number), `actions[${index}] 目标设备`)
    const capabilities = deviceCapabilities(device)
    if (!capabilities.includes(action.type)) {
      bad(`actions[${index}]：设备「${device.name}」不支持动作 ${action.type}`)
    }

    if ((action.type === 'door.unlock' || action.type === 'door.hold') && (device.kind ?? 'terminal') !== 'door') {
      bad(`actions[${index}]：${action.type} 的目标必须是门锁设备（kind=door）`)
    }

    if (action.type === 'door.hold' && admin.role !== 'superadmin') {
      throw createError({ statusCode: 403, message: 'door.hold 仅超级管理员可配置' })
    }

    if (siteId !== null && device.siteId !== null && device.siteId !== siteId) {
      bad(`actions[${index}]：目标设备与规则不在同一站点`)
    }
  }

  return {
    siteId,
    name,
    enabled,
    priority,
    trigger,
    conditions,
    actions,
    cooldownMs,
    maxRunsPerDay,
    stopOnError,
  }
}

export async function insertRuleActions(ruleId: number, actions: AutomationAction[]) {
  if (!actions.length) return

  await db.insert(tables.automationRuleActions).values(actions.map((action, index) => ({
    ruleId,
    seq: index + 1,
    deviceId: action.deviceId ?? null,
    type: action.type,
    params: (action.params ?? {}) as Record<string, unknown>,
    delayMs: action.delayMs ?? 0,
    timeoutMs: action.timeoutMs ?? 2000,
    retries: action.retries ?? 1,
  })))
}

export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const body = await readObjectBody(event)

  const input = await normalizeRuleInput(body, admin)
  const now = new Date()

  const rows = await db.insert(tables.automationRules).values({
    siteId: input.siteId,
    name: input.name,
    enabled: input.enabled,
    priority: input.priority,
    trigger: input.trigger,
    conditions: input.conditions,
    cooldownMs: input.cooldownMs,
    maxRunsPerDay: input.maxRunsPerDay,
    stopOnError: input.stopOnError,
    version: 1,
    createdBy: admin.dbId,
    updatedBy: admin.dbId,
    createdAt: now,
    updatedAt: now,
  }).returning()

  const rule = rows[0]
  try {
    await insertRuleActions(rule.id, input.actions)
  } catch (err) {
    // 动作写入失败时把规则一起清掉，避免留下“有规则没动作”的半截配置
    await db.delete(tables.automationRules).where(eq(tables.automationRules.id, rule.id))
    throw err
  }

  log.info('admin.automation.rule.created', {
    by: admin.dbId,
    ruleId: rule.id,
    name: input.name,
    trigger: input.trigger.type,
    actionCount: input.actions.length,
  })

  event.context.audit = {
    targetType: 'rule',
    targetId: rule.id,
    meta: { name: input.name, trigger: input.trigger.type, actionCount: input.actions.length },
  }

  const view = await loadRuleView(rule.id)
  return { rule: view }
})
