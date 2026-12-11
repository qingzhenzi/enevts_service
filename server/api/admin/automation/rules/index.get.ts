import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import type {
  AutomationAction,
  AutomationCondition,
  AutomationRule,
  AutomationTrigger,
} from '~~/shared/automation'

/** 动作 + 目标设备名；列表/详情/编辑共用 */
export interface AutomationActionView extends AutomationAction {
  deviceName: string | null
}

export interface AutomationRuleView extends AutomationRule {
  /** 触发终端；manual 等无终端触发为 null */
  triggerDevice: { id: number, name: string, kind: string, status: string } | null
  actions: AutomationActionView[]
}

function asTrigger(value: unknown): AutomationTrigger {
  return (value && typeof value === 'object' ? value : { type: 'face.verified' }) as AutomationTrigger
}

function asConditions(value: unknown): AutomationCondition[] {
  return Array.isArray(value) ? value as AutomationCondition[] : []
}

function toAction(row: Record<string, any>, deviceName: string | null): AutomationActionView {
  const action: AutomationActionView = {
    type: row.type,
    deviceName,
    params: row.params ?? undefined,
    delayMs: Number(row.delayMs ?? 0),
    timeoutMs: Number(row.timeoutMs ?? 2000),
    retries: Number(row.retries ?? 1),
  }
  if (row.deviceId !== null && row.deviceId !== undefined) action.deviceId = row.deviceId
  return action
}

function toRuleView(
  row: Record<string, any>,
  actionRows: Record<string, any>[],
  devices: Map<number, Record<string, any>>,
): AutomationRuleView {
  const trigger = asTrigger(row.trigger)
  const terminalId = Number(trigger.params?.terminalDeviceId)
  const terminal = Number.isInteger(terminalId) ? devices.get(terminalId) : undefined

  return {
    id: row.id,
    siteId: row.siteId ?? null,
    name: row.name,
    enabled: Boolean(row.enabled),
    priority: Number(row.priority ?? 100),
    trigger,
    conditions: asConditions(row.conditions),
    actions: [...actionRows]
      .sort((a, b) => Number(a.seq) - Number(b.seq))
      .map(action => toAction(action, action.deviceId ? devices.get(action.deviceId)?.name ?? null : null)),
    cooldownMs: Number(row.cooldownMs ?? 0),
    maxRunsPerDay: row.maxRunsPerDay ?? null,
    stopOnError: Boolean(row.stopOnError),
    version: Number(row.version ?? 1),
    createdBy: row.createdBy ?? null,
    updatedBy: row.updatedBy ?? null,
    createdAt: toIso(row.createdAt) as string,
    updatedAt: toIso(row.updatedAt) as string,
    triggerDevice: terminal
      ? { id: terminal.id, name: terminal.name, kind: terminal.kind ?? 'terminal', status: terminal.status }
      : null,
  }
}

/** 一次性把规则引用的设备查出来，避免逐条 N+1 */
async function loadDevicesForRules(ruleRows: Record<string, any>[], actionRows: Record<string, any>[]) {
  const ids = new Set<number>()
  for (const row of ruleRows) {
    const trigger = asTrigger(row.trigger)
    const terminalId = Number(trigger.params?.terminalDeviceId)
    if (Number.isInteger(terminalId)) ids.add(terminalId)
  }
  for (const row of actionRows) {
    const deviceId = Number(row.deviceId)
    if (Number.isInteger(deviceId)) ids.add(deviceId)
  }

  if (!ids.size) return new Map<number, Record<string, any>>()

  const rows = await db
    .select({
      id: tables.devices.id,
      name: tables.devices.name,
      kind: tables.devices.kind,
      status: tables.devices.status,
    })
    .from(tables.devices)
    .where(inArray(tables.devices.id, [...ids]))
  return new Map(rows.map(row => [row.id, row]))
}

async function loadActionsByRuleIds(ruleIds: number[]) {
  if (!ruleIds.length) return new Map<number, Record<string, any>[]>()
  const rows = await db
    .select()
    .from(tables.automationRuleActions)
    .where(inArray(tables.automationRuleActions.ruleId, ruleIds))
    .orderBy(asc(tables.automationRuleActions.ruleId), asc(tables.automationRuleActions.seq))

  const grouped = new Map<number, Record<string, any>[]>()
  for (const row of rows) {
    const list = grouped.get(row.ruleId) ?? []
    list.push(row)
    grouped.set(row.ruleId, list)
  }
  return grouped
}

/** 列表/详情共享：把规则行组装成 API 形状 */
export async function loadRuleViews(rows: Record<string, any>[]): Promise<AutomationRuleView[]> {
  const actionMap = await loadActionsByRuleIds(rows.map(row => row.id))
  const allActions = [...actionMap.values()].flat()
  const devices = await loadDevicesForRules(rows, allActions)
  return rows.map(row => toRuleView(row, actionMap.get(row.id) ?? [], devices))
}

export async function loadRuleView(id: number): Promise<AutomationRuleView | null> {
  const rows = await db
    .select()
    .from(tables.automationRules)
    .where(eq(tables.automationRules.id, id))
    .limit(1)

  if (!rows[0]) return null
  const [view] = await loadRuleViews(rows)
  return view ?? null
}

function parseEnabled(value: unknown): boolean | null {
  if (value === undefined || value === null || value === '') return null
  const text = String(value).toLowerCase()
  if (text === 'true' || text === '1') return true
  if (text === 'false' || text === '0') return false
  throw createError({ statusCode: 400, message: 'enabled 只能是 true 或 false' })
}

/** 规则列表：deviceId 同时匹配触发终端和任一动作目标（设计 §10.1） */
export default defineEventHandler(async (event) => {
  await requireAdmin(event)

  const query = getQuery(event)
  const { limit, offset } = parsePagination(event)

  const conditions: any[] = []
  if (query.siteId !== undefined && query.siteId !== '') {
    const siteId = Number(query.siteId)
    if (!Number.isInteger(siteId) || siteId <= 0) {
      throw createError({ statusCode: 400, message: 'siteId 无效' })
    }
    conditions.push(eq(tables.automationRules.siteId, siteId))
  }

  const enabled = parseEnabled(query.enabled)
  if (enabled !== null) conditions.push(eq(tables.automationRules.enabled, enabled))

  const q = String(query.q ?? '').trim().toLowerCase()
  if (q) {
    conditions.push(sql`lower(${tables.automationRules.name}) like ${`%${q}%`}`)
  }

  const deviceId = query.deviceId !== undefined && query.deviceId !== '' ? Number(query.deviceId) : null
  if (deviceId !== null && (!Number.isInteger(deviceId) || deviceId <= 0)) {
    throw createError({ statusCode: 400, message: 'deviceId 无效' })
  }

  const rows = await db
    .select()
    .from(tables.automationRules)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(tables.automationRules.priority), asc(tables.automationRules.id))

  const views = await loadRuleViews(rows)
  const filtered = deviceId === null
    ? views
    : views.filter((rule) => {
      if (Number(rule.trigger.params?.terminalDeviceId) === deviceId) return true
      return rule.actions.some(action => action.deviceId === deviceId)
    })

  return {
    items: filtered.slice(offset, offset + limit),
    total: filtered.length,
    limit,
    offset,
  }
})
