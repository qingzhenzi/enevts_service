/**
 * 联动执行引擎（设计 §6、§6.7）。
 *
 * 生命周期（严格区分「同步匹配」和「网络等待」）：
 *   请求线程内同步匹配（不落库）
 *     → 未命中：只写日志，不建 run
 *     → 命中：每条规则一个短事务写 automation_runs + automation_run_actions，提交后才投递
 *        ├─ 冷却/日上限 → 写 skipped run（便于解释“为什么没执行”）
 *        └─ 门锁动作：投递后同步等 ack（最多 ackTimeout），返回 UnlockResult
 *           灯/音响/屏：异步投递，不阻塞回执
 *
 * 关键安全约束：
 * - 绝不在数据库事务里等网络：短事务先 commit，再 request/await；
 * - 没拿到 ack 绝不对终端说“已开”（超时 → pending，不是 failed/成功）；
 * - 门锁离线直接 unavailable，不空等；
 * - 开锁结果不写进错误日志（错误日志只带 actionId/deviceId/错误码）。
 */
import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, gte, inArray, isNotNull, ne, sql } from 'drizzle-orm'
import type {
  AutomationAction,
  AutomationActionParams,
  AutomationActionType,
  AutomationCondition,
  AutomationRule,
  AutomationRunStatus,
  AutomationTrigger,
  AutomationTriggerType,
  UnlockResult,
  UnlockStatus,
  UnlockStatusResponse,
} from '../../../shared/automation'
import { db, dbIsPg, tables } from '../db'
import { decryptDeviceSecret } from '../crypto'
import { toIso } from '../datetime'
import { currentTrace, log, newTraceId } from '../trace'
import {
  canDispatchAction,
  isDoorAction,
  isManualActionSupported,
  isPositiveTrigger,
  validateActionBinding,
} from './capabilities'
import { matchRules, type AutomationEvent, type AutomationPersonInfo } from './matcher'
import { getDeviceChannel, notifyUnlockWaiters } from './channel'
import { emitAutomationRun } from './events'
import {
  WsRequestError,
  buildCommandSignature,
  type CommandAck,
  type OutboundCommand,
} from './ws-hub'

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

function envInt(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name])
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.floor(value)))
}

/** 门锁 ack 等待：默认 2500ms，范围 1500–5000（设计 §6.7.7） */
export function getUnlockAckTimeoutMs(): number {
  return envInt('AUTOMATION_UNLOCK_ACK_TIMEOUT_MS', 2_500, 1_500, 5_000)
}

/** 最近开锁短路窗口：同 (personId, doorDeviceId) 5s 内不二次投递（设计 §6.2） */
const RECENT_UNLOCK_WINDOW_MS = envInt('AUTOMATION_UNLOCK_DEDUPE_WINDOW_MS', 5_000, 1_000, 60_000)

const DOOR_TTL_MS = 3_000
const ACTION_TIMEOUT_DEFAULT_MS = 3_000

const P0_TRIGGER_TYPES: ReadonlySet<AutomationTriggerType> = new Set<AutomationTriggerType>([
  'face.verified',
  'face.rejected',
  'access.verified',
  'manual',
])

const ENGINE_ACTION_TYPES: ReadonlySet<AutomationActionType> = new Set<AutomationActionType>([
  'door.unlock',
  'door.hold',
  'lamp.on',
  'lamp.off',
  'lamp.toggle',
  'lamp.set',
  'speaker.tts',
  'speaker.play',
  'display.show',
])

const ACTION_TTL_MS: Partial<Record<AutomationActionType, number>> = {
  'door.unlock': DOOR_TTL_MS,
  'door.hold': 2_000,
  'lamp.on': 10_000,
  'lamp.off': 10_000,
  'lamp.toggle': 10_000,
  'lamp.set': 10_000,
  'speaker.tts': 5_000,
  'speaker.play': 5_000,
  'display.show': 10_000,
}

// ---------------------------------------------------------------------------
// 对外类型
// ---------------------------------------------------------------------------

export interface TriggerAutomationInput {
  type: AutomationTriggerType
  sourceDeviceId?: number | null
  personId?: number | null
  /** 幂等键来源：challengeId / checkinEventId；缺省时不做事件级去重 */
  triggerRef?: string | null
  traceId?: string | null
  payload?: Record<string, unknown>
  /** 服务端接收时间；缺省 now。条件求值只用它，不用设备 occurredAt */
  receivedAt?: Date
  decision?: 'match' | 'no_match' | null
  reason?: string | null
  /** access.verified 的验证方式，由设备上报归一化（card/pin/face/qr/other/unknown） */
  method?: string | null
  direction?: 'in' | 'out' | null
  level?: 'L1' | 'L2' | null
  irMode?: 'off' | 'optional' | 'required' | null
  durationMs?: number | null
  actorId?: number | null
}

export interface TriggeredRun {
  runId: number
  ruleId: number | null
  ruleName: string
  status: AutomationRunStatus
  reason?: string | null
  actionIds: string[]
}

export interface TriggerAutomationResult {
  matched: boolean
  deduped: boolean
  /** 命中开锁规则时有值；未命中/没有门锁动作时为 null（响应不带 unlock 字段） */
  unlock: UnlockResult | null
  runs: TriggeredRun[]
}

export interface ManualActionInput {
  deviceId: number
  type: AutomationActionType
  params?: AutomationActionParams
  actorId: number | null
  reason: string
  traceId?: string | null
}

export type ManualActionStatus = 'acked' | 'failed' | 'timed_out' | 'expired'

export interface ManualActionResult {
  runId: number
  actionId: string
  status: AutomationRunStatus
  actionStatus: ManualActionStatus
  unlock: UnlockResult | null
  reason?: string | null
}

// ---------------------------------------------------------------------------
// 内存状态：最近开锁短路 + 规则锁
// ---------------------------------------------------------------------------

interface RecentUnlockEntry {
  actionId: string
  personId: number
  doorDeviceId: number
  durationMs: number
  expiresAt: Date
  status: UnlockStatus
  at: Date
  reason: string | null
}

const globalRef = globalThis as any
const recentUnlocks: Map<string, RecentUnlockEntry> = (globalRef.__automationRecentUnlocks ??= new Map())

function recentKey(personId: number, doorDeviceId: number): string {
  return `${personId}:${doorDeviceId}`
}

function recentUnlockFor(personId: number, doorDeviceId: number): RecentUnlockEntry | null {
  const key = recentKey(personId, doorDeviceId)
  const entry = recentUnlocks.get(key)
  if (!entry) return null
  if (Date.now() - entry.at.getTime() > RECENT_UNLOCK_WINDOW_MS) {
    recentUnlocks.delete(key)
    return null
  }
  return entry
}

function rememberRecentUnlock(entry: RecentUnlockEntry) {
  recentUnlocks.set(recentKey(entry.personId, entry.doorDeviceId), entry)
  if (recentUnlocks.size > 1_000) {
    const now = Date.now()
    for (const [key, value] of recentUnlocks) {
      if (now - value.at.getTime() > RECENT_UNLOCK_WINDOW_MS) recentUnlocks.delete(key)
    }
  }
}

function entryToUnlockResult(entry: RecentUnlockEntry): UnlockResult {
  return {
    actionId: entry.actionId,
    status: entry.status,
    doorDeviceId: entry.doorDeviceId,
    durationMs: entry.durationMs,
    at: entry.at.toISOString(),
    expiresAt: entry.expiresAt.toISOString(),
    pollAfterMs: entry.status === 'pending' ? 500 : undefined,
    reason: entry.reason,
  }
}

/** 插件定时清理用 */
export function pruneRecentUnlocks(now = Date.now()): number {
  let removed = 0
  for (const [key, entry] of recentUnlocks) {
    if (now - entry.at.getTime() > RECENT_UNLOCK_WINDOW_MS) {
      recentUnlocks.delete(key)
      removed++
    }
  }
  return removed
}

const ruleQueues = new Map<number, Promise<void>>()

/** 同一规则的冷却检查 + 建 run 在进程内串行，避免并发触发同时越过冷却 */
async function withRuleLock<T>(ruleId: number, task: () => Promise<T>): Promise<T> {
  const previous = ruleQueues.get(ruleId) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => gate, () => gate)
  ruleQueues.set(ruleId, tail)
  try {
    await previous.catch(() => {})
    return await task()
  } finally {
    release()
    if (ruleQueues.get(ruleId) === tail) ruleQueues.delete(ruleId)
  }
}

// ---------------------------------------------------------------------------
// 时间 / 站点时区
// ---------------------------------------------------------------------------

function timezoneOffsetMs(date: Date, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(date)
    const values: Record<string, number> = {}
    for (const part of parts) {
      if (part.type !== 'literal') values[part.type] = Number(part.value)
    }
    const hour = values.hour === 24 ? 0 : values.hour
    const asUtc = Date.UTC(values.year, values.month - 1, values.day, hour, values.minute, values.second)
    return asUtc - date.getTime()
  } catch {
    return 0
  }
}

/** 站点本地自然日 00:00 对应的 UTC 时刻（每日上限按它切分） */
export function startOfZonedDay(date: Date, timeZone: string): Date {
  const local = new Date(date.getTime() + timezoneOffsetMs(date, timeZone))
  const localMidnightAsUtc = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate(),
    0, 0, 0,
  )
  const offset = timezoneOffsetMs(new Date(localMidnightAsUtc), timeZone)
  return new Date(localMidnightAsUtc - offset)
}

async function resolveSiteTimezone(siteId: number | null): Promise<string> {
  try {
    if (siteId != null) {
      const rows = await db
        .select({ timezone: tables.sites.timezone })
        .from(tables.sites)
        .where(eq(tables.sites.id, siteId))
        .limit(1)
      if (rows[0]?.timezone) return rows[0].timezone
    }
    const fallback = await db
      .select({ timezone: tables.sites.timezone })
      .from(tables.sites)
      .limit(1)
    return fallback[0]?.timezone || 'Asia/Shanghai'
  } catch {
    return 'Asia/Shanghai'
  }
}

// ---------------------------------------------------------------------------
// 数据读取
// ---------------------------------------------------------------------------

type DeviceRow = any
type RuleRow = any

async function loadDevice(deviceId: number): Promise<DeviceRow | null> {
  const rows = await db.select().from(tables.devices).where(eq(tables.devices.id, deviceId)).limit(1)
  return rows[0] ?? null
}

async function loadDevices(deviceIds: number[]): Promise<Map<number, DeviceRow>> {
  const ids = [...new Set(deviceIds.filter((id) => Number.isInteger(id) && id > 0))]
  if (ids.length === 0) return new Map()
  const rows = await db.select().from(tables.devices).where(inArray(tables.devices.id, ids))
  return new Map(rows.map((row: DeviceRow) => [row.id, row]))
}

async function loadPersonInfo(personId: number): Promise<AutomationPersonInfo | null> {
  const rows = await db
    .select({ id: tables.persons.id, department: tables.persons.department, meta: tables.persons.meta })
    .from(tables.persons)
    .where(eq(tables.persons.id, personId))
    .limit(1)
  const row = rows[0]
  if (!row) return null
  const meta = row.meta && typeof row.meta === 'object' ? row.meta as Record<string, unknown> : {}
  const rawTags = meta.tags
  const tags = Array.isArray(rawTags)
    ? rawTags.filter((tag): tag is string => typeof tag === 'string')
    : []
  return { id: row.id, department: row.department ?? null, tags }
}

function toRule(row: RuleRow, actions: RuleRow[]): AutomationRule {
  return {
    id: row.id,
    siteId: row.siteId ?? null,
    name: row.name,
    enabled: Boolean(row.enabled),
    priority: Number(row.priority) || 0,
    trigger: row.trigger,
    conditions: Array.isArray(row.conditions) ? row.conditions as AutomationCondition[] : [],
    actions: actions
      .filter((action) => action.type)
      .sort((a, b) => Number(a.seq) - Number(b.seq))
      .map((action) => ({
        type: action.type as AutomationActionType,
        deviceId: action.deviceId ?? undefined,
        params: (action.params ?? undefined) as AutomationActionParams | undefined,
        delayMs: Number(action.delayMs) || 0,
        timeoutMs: Number(action.timeoutMs) || ACTION_TIMEOUT_DEFAULT_MS,
        retries: Number(action.retries) || 0,
      })),
    cooldownMs: Number(row.cooldownMs) || 0,
    maxRunsPerDay: row.maxRunsPerDay == null ? null : Number(row.maxRunsPerDay),
    stopOnError: Boolean(row.stopOnError),
    version: Number(row.version) || 1,
    createdBy: row.createdBy ?? null,
    updatedBy: row.updatedBy ?? null,
    createdAt: toIso(row.createdAt) ?? new Date(0).toISOString(),
    updatedAt: toIso(row.updatedAt) ?? new Date(0).toISOString(),
  }
}

async function loadEnabledRules(type: AutomationTriggerType): Promise<AutomationRule[]> {
  const rows: RuleRow[] = await db
    .select()
    .from(tables.automationRules)
    .where(eq(tables.automationRules.enabled, true))

  // trigger 是 JSON 列，跨 SQLite/PG 用 JS 过滤最稳（规则数量几十~几百）
  const candidates = rows.filter((row) => (row.trigger as AutomationTrigger | null)?.type === type)
  if (candidates.length === 0) return []

  const actionRows: RuleRow[] = await db
    .select()
    .from(tables.automationRuleActions)
    .where(inArray(tables.automationRuleActions.ruleId, candidates.map((row) => row.id)))
    .orderBy(asc(tables.automationRuleActions.ruleId), asc(tables.automationRuleActions.seq))

  const byRule = new Map<number, RuleRow[]>()
  for (const action of actionRows) {
    const list = byRule.get(action.ruleId) ?? []
    list.push(action)
    byRule.set(action.ruleId, list)
  }

  return candidates.map((row) => toRule(row, byRule.get(row.id) ?? []))
}

async function lastExecutedAt(ruleId: number): Promise<Date | null> {
  const rows = await db
    .select({ createdAt: tables.automationRuns.createdAt })
    .from(tables.automationRuns)
    .where(and(
      eq(tables.automationRuns.ruleId, ruleId),
      ne(tables.automationRuns.status, 'skipped'),
    ))
    .orderBy(desc(tables.automationRuns.createdAt))
    .limit(1)
  return rows[0]?.createdAt ?? null
}

async function countRunsToday(ruleId: number, timeZone: string, now: Date): Promise<number> {
  const dayStart = startOfZonedDay(now, timeZone)
  const rows = await db
    .select({ value: sql<number>`count(*)` })
    .from(tables.automationRuns)
    .where(and(
      eq(tables.automationRuns.ruleId, ruleId),
      gte(tables.automationRuns.createdAt, dayStart),
      ne(tables.automationRuns.status, 'skipped'),
    ))
  return Number(rows[0]?.value ?? 0)
}

// ---------------------------------------------------------------------------
// 短事务：run + actions
// ---------------------------------------------------------------------------

interface RunActionInsert {
  seq: number
  deviceId: number | null
  actionId: string
  type: string
  params: Record<string, unknown> | null
  status: string
  error: string | null
  expiresAt: Date | null
}

interface InsertRunInput {
  ruleId: number | null
  ruleVersion: number | null
  ruleSnapshot: unknown
  dedupeKey: string
  triggerType: string
  triggerRef: string | null
  sourceDeviceId: number | null
  personId: number | null
  status: string
  reason: string | null
  traceId: string | null
  payload: Record<string, unknown> | null
  startedAt: Date | null
  actions: RunActionInsert[]
}

interface InsertRunResult {
  run: RuleRow | null
  deduped: boolean
}

function runValues(input: InsertRunInput) {
  return {
    ruleId: input.ruleId,
    ruleVersion: input.ruleVersion,
    ruleSnapshot: input.ruleSnapshot as any,
    dedupeKey: input.dedupeKey,
    triggerType: input.triggerType,
    triggerRef: input.triggerRef,
    sourceDeviceId: input.sourceDeviceId,
    personId: input.personId,
    status: input.status,
    reason: input.reason,
    traceId: input.traceId,
    payload: input.payload as any,
    startedAt: input.startedAt,
    finishedAt: input.status === 'skipped' ? new Date() : null,
  }
}

function actionValues(input: InsertRunInput) {
  return input.actions.map((action) => ({
    seq: action.seq,
    deviceId: action.deviceId,
    actionId: action.actionId,
    type: action.type,
    params: action.params as any,
    status: action.status,
    error: action.error,
    expiresAt: action.expiresAt,
  }))
}

/**
 * 写 run + action 的短事务：必须同步完成、不包含任何 await 网络。
 * SQLite（better-sqlite3）的事务回调必须是同步的，所以按方言分两条路径。
 */
async function insertRunAndActions(input: InsertRunInput): Promise<InsertRunResult> {
  const values = runValues(input)
  const actions = actionValues(input)

  if (dbIsPg) {
    return await db.transaction(async (tx: any) => {
      const inserted = await tx.insert(tables.automationRuns)
        .values(values)
        .onConflictDoNothing({ target: tables.automationRuns.dedupeKey })
        .returning()
      const run = inserted[0]
      if (!run) {
        const existing = await tx.select().from(tables.automationRuns)
          .where(eq(tables.automationRuns.dedupeKey, input.dedupeKey))
          .limit(1)
        return { run: existing[0] ?? null, deduped: true }
      }
      if (actions.length > 0) {
        await tx.insert(tables.automationRunActions)
          .values(actions.map((action) => ({ ...action, runId: run.id })))
      }
      return { run, deduped: false }
    })
  }

  return db.transaction((tx: any) => {
    const inserted = tx.insert(tables.automationRuns)
      .values(values)
      .onConflictDoNothing({ target: tables.automationRuns.dedupeKey })
      .returning()
      .all()
    const run = inserted[0]
    if (!run) {
      const existing = tx.select().from(tables.automationRuns)
        .where(eq(tables.automationRuns.dedupeKey, input.dedupeKey))
        .limit(1)
        .all()
      return { run: existing[0] ?? null, deduped: true }
    }
    if (actions.length > 0) {
      tx.insert(tables.automationRunActions)
        .values(actions.map((action) => ({ ...action, runId: run.id })))
        .run()
    }
    return { run, deduped: false }
  })
}

// ---------------------------------------------------------------------------
// 动作参数/状态
// ---------------------------------------------------------------------------

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

/** 运行时再次夹紧时长：任何配置都不可能产生 >10s 的开锁脉冲（设计 §11） */
export function normalizeActionParams(
  type: AutomationActionType,
  params: AutomationActionParams | undefined,
): Record<string, unknown> {
  const input = (params ?? {}) as AutomationActionParams
  switch (type) {
    case 'door.unlock':
      return { durationMs: clampNumber(input.durationMs, 300, 10_000, 3_000) }
    case 'door.hold':
      return { durationMs: clampNumber(input.durationMs, 300, 3_600_000, 3_000) }
    case 'lamp.on':
    case 'lamp.off':
    case 'lamp.toggle':
      return {}
    case 'lamp.set':
      return {
        on: input.on !== false,
        brightness: clampNumber(input.brightness, 0, 100, 100),
      }
    case 'speaker.tts':
      return {
        text: typeof input.text === 'string' ? input.text.slice(0, 200) : '',
        volume: clampNumber(input.volume, 0, 100, 50),
        ...(typeof input.lang === 'string' && input.lang ? { lang: input.lang.slice(0, 16) } : {}),
      }
    case 'speaker.play':
      return { soundId: typeof input.soundId === 'string' ? input.soundId.slice(0, 64) : '' }
    case 'display.show':
      return {
        templateId: typeof input.templateId === 'string' ? input.templateId.slice(0, 64) : '',
        ...(typeof input.text === 'string' ? { text: input.text.slice(0, 200) } : {}),
      }
    default:
      return { ...(input as Record<string, unknown>) }
  }
}

function ttlForAction(type: AutomationActionType, ackTimeoutMs: number): number {
  const base = ACTION_TTL_MS[type] ?? 10_000
  if (isDoorAction(type)) {
    // ack 等待可能被 env 调到 5000，TTL 必须覆盖等待窗口
    return Math.max(base, ackTimeoutMs + 500)
  }
  return base
}

/** 门锁脉冲时长：unlock 硬上限 10s；hold 上限 1h（设计 §5.3） */
export function clampDoorDuration(type: AutomationActionType, params: Record<string, unknown>): number {
  return type === 'door.hold'
    ? clampNumber(params.durationMs, 300, 3_600_000, 3_000)
    : clampNumber(params.durationMs, 300, 10_000, 3_000)
}

function actionTimeoutMs(action: AutomationAction, type: AutomationActionType, ackTimeoutMs: number): number {
  if (isDoorAction(type)) return ackTimeoutMs
  return clampNumber(action.timeoutMs, 500, 10_000, ACTION_TIMEOUT_DEFAULT_MS)
}

function actionStatusToUnlockStatus(status: string, error: string | null): UnlockStatus {
  if (status === 'acked') return 'unlocked'
  if (status === 'failed') return error === 'unavailable' ? 'unavailable' : 'failed'
  if (status === 'timed_out') return 'pending'
  if (status === 'expired') return 'unknown'
  return 'pending'
}

/** 冷却是否拦截：cooldownMs<=0 或不限时永不拦截；时间由调用方传入（服务端接收时间） */
export function isCooldownBlocked(cooldownMs: number, lastExecutedAt: Date | null, now: Date): boolean {
  if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) return false
  if (!lastExecutedAt) return false
  return now.getTime() - new Date(lastExecutedAt).getTime() < cooldownMs
}

/** 站点本地自然日的日上限是否已达（maxRunsPerDay 为空 = 不限） */
export function isDailyQuotaExceeded(maxRunsPerDay: number | null | undefined, runsToday: number): boolean {
  if (maxRunsPerDay == null) return false
  if (!Number.isFinite(maxRunsPerDay) || maxRunsPerDay <= 0) return false
  return runsToday >= maxRunsPerDay
}

/** 由动作状态推导 run 状态（纯函数，设计 §6.1/§6.5） */
export function computeRunStatus(statuses: string[]): AutomationRunStatus {
  if (statuses.length === 0) return 'succeeded'
  const isTerminalFailure = (status: string) => status === 'failed' || status === 'expired'
  const isTerminal = (status: string) => isTerminalFailure(status) || status === 'acked' || status === 'timed_out' || status === 'skipped'

  const anyAcked = statuses.some((status) => status === 'acked')
  const anyFailure = statuses.some(isTerminalFailure)
  const anyTimeout = statuses.some((status) => status === 'timed_out')
  const allTerminal = statuses.every(isTerminal)

  if (!allTerminal) {
    if (anyAcked && (anyFailure || anyTimeout)) return 'partial'
    return 'running'
  }
  if (statuses.every((status) => status === 'acked' || status === 'skipped')) return 'succeeded'
  if (anyAcked) return 'partial'
  if (anyTimeout) return 'partial'
  return 'failed'
}

// ---------------------------------------------------------------------------
// 实时流：run 上下文 + 增量事件（设计 §8.7）
// ---------------------------------------------------------------------------

const RUN_STREAM_TTL_MS = 10 * 60_000
const RUN_STREAM_MAX_ENTRIES = 2_000
/** 时间清理的节流窗口：高频触发时不必每次都遍历 Map */
const RUN_STREAM_PRUNE_INTERVAL_MS = 30_000

interface AutomationRunContext {
  ruleId: number | null
  sourceDeviceId: number | null
  deviceIds: number[]
  createdAt: number
}

interface AutomationRunStreamState {
  /** 已发布过的 (runId,status,reason) 签名，用于去重 */
  signature: string
  at: number
}

// 与 recentUnlocks 一样挂 globalThis：dev HMR / Nitro 多 chunk 下保持同一份内存状态
const runContexts: Map<number, AutomationRunContext> =
  (globalRef.__automationRunContexts ??= new Map<number, AutomationRunContext>())
const emittedRunStates: Map<number, AutomationRunStreamState> =
  (globalRef.__automationEmittedRunStates ??= new Map<number, AutomationRunStreamState>())
let lastRunStreamPruneAt = 0

function uniqueDeviceIds(deviceIds: Array<number | null | undefined>): number[] {
  const result: number[] = []
  const seen = new Set<number>()
  for (const deviceId of deviceIds) {
    if (typeof deviceId !== 'number' || !Number.isInteger(deviceId) || deviceId <= 0) continue
    if (seen.has(deviceId)) continue
    seen.add(deviceId)
    result.push(deviceId)
  }
  return result
}

/**
 * 清理实时流内存状态：超过 10 分钟或超过 2000 条的 run 上下文/去重记录。
 * Map 的迭代顺序就是插入顺序，超容量时从最老的开始删。
 */
function pruneRunStreamState(now = Date.now(), force = false): number {
  const overflow = runContexts.size > RUN_STREAM_MAX_ENTRIES
    || emittedRunStates.size > RUN_STREAM_MAX_ENTRIES
  if (!force && !overflow && now - lastRunStreamPruneAt < RUN_STREAM_PRUNE_INTERVAL_MS) return 0
  lastRunStreamPruneAt = now

  let removed = 0
  for (const [runId, context] of runContexts) {
    if (now - context.createdAt > RUN_STREAM_TTL_MS) {
      runContexts.delete(runId)
      removed++
    }
  }
  for (const runId of runContexts.keys()) {
    if (runContexts.size <= RUN_STREAM_MAX_ENTRIES) break
    runContexts.delete(runId)
    removed++
  }

  for (const [runId, state] of emittedRunStates) {
    if (now - state.at > RUN_STREAM_TTL_MS) {
      emittedRunStates.delete(runId)
      removed++
    }
  }
  for (const runId of emittedRunStates.keys()) {
    if (emittedRunStates.size <= RUN_STREAM_MAX_ENTRIES) break
    emittedRunStates.delete(runId)
    removed++
  }
  return removed
}

/** run 创建成功后登记上下文；最终事件里用它补齐 deviceIds */
function rememberRunContext(input: {
  runId: number
  ruleId: number | null
  sourceDeviceId: number | null
  deviceIds: Array<number | null | undefined>
}, now = Date.now()): void {
  if (!Number.isInteger(input.runId) || input.runId <= 0) return
  runContexts.set(input.runId, {
    ruleId: input.ruleId,
    sourceDeviceId: input.sourceDeviceId,
    deviceIds: uniqueDeviceIds(input.deviceIds),
    createdAt: now,
  })
  pruneRunStreamState(now)
}

/**
 * 发布 run.updated：相同 (runId,status,reason) 只发一次。
 * 事件里的 status/reason 由调用方传入「最终 run 行」的值。
 */
function publishRunUpdate(input: {
  runId: number
  status: string
  reason: string | null
  ruleId: number | null
  sourceDeviceId: number | null
  deviceIds: Array<number | null | undefined>
}, now = Date.now()): void {
  const signature = `${input.status}\u0000${input.reason ?? ''}`
  const previous = emittedRunStates.get(input.runId)
  if (previous?.signature === signature) {
    pruneRunStreamState(now)
    return
  }

  const deviceIds = uniqueDeviceIds(input.deviceIds)
  emittedRunStates.set(input.runId, { signature, at: now })
  pruneRunStreamState(now)

  emitAutomationRun({
    type: 'run.updated',
    runId: input.runId,
    ruleId: input.ruleId,
    status: input.status,
    reason: input.reason,
    sourceDeviceId: input.sourceDeviceId,
    deviceIds,
    at: new Date(now).toISOString(),
  })
}

/**
 * skipped run 插入后登记上下文并发布终态事件。
 * skipped 不会进入执行阶段、也不会再调用 finalizeRun，所以在这里发一次。
 */
function publishSkippedRun(input: {
  run: RuleRow
  ruleId: number
  sourceDeviceId: number | null
  deviceIds: Array<number | null | undefined>
  fallbackReason: string
}): void {
  const run = input.run
  if (!run) return
  const runId = Number(run.id)
  if (!Number.isInteger(runId) || runId <= 0) return

  rememberRunContext({
    runId,
    ruleId: input.ruleId,
    sourceDeviceId: input.sourceDeviceId,
    deviceIds: input.deviceIds,
  })
  publishRunUpdate({
    runId,
    status: String(run.status ?? 'skipped'),
    reason: run.reason == null ? input.fallbackReason : String(run.reason),
    ruleId: input.ruleId,
    sourceDeviceId: input.sourceDeviceId,
    deviceIds: input.deviceIds,
  })
}

async function finalizeRun(
  runId: number,
  options: { reason?: string | null; forceStatus?: AutomationRunStatus } = {},
): Promise<AutomationRunStatus> {
  const actionRows: RuleRow[] = await db
    .select({ status: tables.automationRunActions.status })
    .from(tables.automationRunActions)
    .where(eq(tables.automationRunActions.runId, runId))

  const status = options.forceStatus ?? computeRunStatus(actionRows.map((row) => String(row.status)))
  const now = new Date()

  const runRows: RuleRow[] = await db
    .select({ createdAt: tables.automationRuns.createdAt, startedAt: tables.automationRuns.startedAt })
    .from(tables.automationRuns)
    .where(eq(tables.automationRuns.id, runId))
    .limit(1)
  const createdAt = runRows[0]?.createdAt ? new Date(runRows[0].createdAt) : now
  const startedAt = runRows[0]?.startedAt ? new Date(runRows[0].startedAt) : createdAt

  const patch: Record<string, unknown> = {
    status,
    latencyMs: Math.max(0, now.getTime() - startedAt.getTime()),
  }
  if (options.reason !== undefined) patch.reason = options.reason
  if (status !== 'running') patch.finishedAt = now

  await db.update(tables.automationRuns).set(patch).where(eq(tables.automationRuns.id, runId))

  // 实时流：DB 更新后再读一次最终行，事件里的 status/reason 以落库结果为准。
  // 迟到 ack / 异步动作回调再次 finalize 时也会走到这里；相同状态由 publishRunUpdate 去重。
  try {
    const finalRows: RuleRow[] = await db
      .select({
        status: tables.automationRuns.status,
        reason: tables.automationRuns.reason,
        ruleId: tables.automationRuns.ruleId,
        sourceDeviceId: tables.automationRuns.sourceDeviceId,
      })
      .from(tables.automationRuns)
      .where(eq(tables.automationRuns.id, runId))
      .limit(1)
    const finalRow = finalRows[0]
    if (finalRow) {
      const context = runContexts.get(runId)
      let deviceIds = context ? context.deviceIds : null
      if (!deviceIds) {
        // 上下文已按 TTL/容量清理（进程重启、超时收尾等）：从动作行补齐
        const actionDeviceRows: RuleRow[] = await db
          .select({ deviceId: tables.automationRunActions.deviceId })
          .from(tables.automationRunActions)
          .where(eq(tables.automationRunActions.runId, runId))
        deviceIds = uniqueDeviceIds(actionDeviceRows.map((row) => row.deviceId))
      }
      publishRunUpdate({
        runId,
        status: String(finalRow.status),
        reason: finalRow.reason == null ? null : String(finalRow.reason),
        ruleId: finalRow.ruleId == null ? null : Number(finalRow.ruleId),
        sourceDeviceId: finalRow.sourceDeviceId == null ? null : Number(finalRow.sourceDeviceId),
        deviceIds,
      })
    }
  } catch (err) {
    // 实时流只是旁路：任何失败都不能改写 finalize 的返回值/状态机
    log.warn('automation.stream.emit_failed', { runId, message: (err as Error).message })
  }

  return status
}

async function markRunRunning(runId: number) {
  await db.update(tables.automationRuns)
    .set({ status: 'running', startedAt: new Date() })
    .where(and(
      eq(tables.automationRuns.id, runId),
      eq(tables.automationRuns.status, 'queued'),
    ))
}

async function updateAction(
  actionId: string,
  patch: Record<string, unknown>,
) {
  await db.update(tables.automationRunActions)
    .set(patch)
    .where(eq(tables.automationRunActions.actionId, actionId))
}

async function upsertDeviceCommand(input: {
  actionId: string
  deviceId: number
  command: OutboundCommand
  expiresAt: Date
  status: string
}) {
  try {
    await db.insert(tables.deviceCommands).values({
      actionId: input.actionId,
      deviceId: input.deviceId,
      payload: {
        type: input.command.type,
        params: input.command.params ?? {},
        issuedAt: input.command.issuedAt,
        expiresAt: input.command.expiresAt,
      },
      status: input.status,
      attempts: 1,
      expiresAt: input.expiresAt,
    }).onConflictDoNothing({ target: tables.deviceCommands.actionId })
  } catch (err) {
    // 账本写失败不能影响开锁主流程
    log.warn('automation.command.ledger_insert_failed', {
      actionId: input.actionId,
      deviceId: input.deviceId,
      message: (err as Error).message,
    })
  }
}

async function updateDeviceCommand(actionId: string, patch: Record<string, unknown>) {
  try {
    await db.update(tables.deviceCommands).set(patch).where(eq(tables.deviceCommands.actionId, actionId))
  } catch (err) {
    log.warn('automation.command.ledger_update_failed', {
      actionId,
      message: (err as Error).message,
    })
  }
}

function commandSignature(device: DeviceRow, action: { actionId: string; type: string; expiresAt: Date }): string | undefined {
  if (!device?.hmacSecretEnc) return undefined
  try {
    const secret = decryptDeviceSecret(device.hmacSecretEnc)
    return buildCommandSignature(secret, {
      id: action.actionId,
      type: action.type,
      expiresAt: action.expiresAt.toISOString(),
    })
  } catch (err) {
    log.error('automation.command.sign_failed', {
      deviceId: device?.id,
      actionId: action.actionId,
      message: (err as Error).message,
    })
    return undefined
  }
}

// ---------------------------------------------------------------------------
// 计划：一次触发里每条命中规则怎么落库
// ---------------------------------------------------------------------------

interface PlannedAction {
  seq: number
  actionId: string
  type: AutomationActionType
  deviceId: number | null
  device: DeviceRow | null
  params: Record<string, unknown>
  raw: AutomationAction
  expiresAt: Date
  timeoutMs: number
  /** 计划阶段就确定无法执行（设备缺失/能力不匹配/动作未支持） */
  invalidReason: string | null
}

interface RunPlan {
  rule: AutomationRule
  runId: number
  actions: PlannedAction[]
  sourceDeviceId: number | null
  personId: number | null
  traceId: string
}

type PrepareResult =
  | { kind: 'planned'; plan: RunPlan }
  | { kind: 'skipped'; summary: TriggeredRun }
  | { kind: 'deduped'; summary: TriggeredRun; unlock: UnlockResult | null }
  | { kind: 'short_circuit'; summary: TriggeredRun; unlock: UnlockResult }

interface PrepareContext {
  input: TriggerAutomationInput
  event: AutomationEvent
  person: AutomationPersonInfo | null
  timezone: string
  traceId: string
  receivedAt: Date
}

function buildEvent(input: TriggerAutomationInput, receivedAt: Date): AutomationEvent {
  return {
    type: input.type,
    sourceDeviceId: input.sourceDeviceId ?? null,
    personId: input.personId ?? null,
    receivedAt,
    decision: input.decision ?? null,
    reason: input.reason ?? null,
    method: input.method ?? null,
    direction: input.direction ?? null,
    level: input.level ?? null,
    irMode: input.irMode ?? null,
    durationMs: input.durationMs ?? null,
    actorId: input.actorId ?? null,
  }
}

function ruleSnapshotOf(rule: AutomationRule) {
  return {
    id: rule.id,
    name: rule.name,
    priority: rule.priority,
    trigger: rule.trigger,
    conditions: rule.conditions,
    actions: rule.actions,
    cooldownMs: rule.cooldownMs,
    maxRunsPerDay: rule.maxRunsPerDay,
    stopOnError: rule.stopOnError,
    version: rule.version,
  }
}

function summarizeRun(
  run: RuleRow,
  rule: AutomationRule,
  status: string,
  reason: string | null,
  actionIds: string[],
): TriggeredRun {
  return {
    runId: Number(run.id),
    ruleId: rule.id,
    ruleName: rule.name,
    status: status as AutomationRunStatus,
    reason,
    actionIds,
  }
}

async function existingUnlockForRun(runId: number): Promise<UnlockResult | null> {
  const rows: RuleRow[] = await db
    .select()
    .from(tables.automationRunActions)
    .where(eq(tables.automationRunActions.runId, runId))
    .orderBy(asc(tables.automationRunActions.seq))

  const doorAction = rows.find((row) => isDoorAction(String(row.type)))
  if (!doorAction) return null

  const error = doorAction.error ? String(doorAction.error) : null
  const status = actionStatusToUnlockStatus(String(doorAction.status), error)
  const expiresAt = doorAction.expiresAt ? new Date(doorAction.expiresAt) : new Date()
  const at = doorAction.ackedAt
    ? new Date(doorAction.ackedAt)
    : doorAction.dispatchedAt
      ? new Date(doorAction.dispatchedAt)
      : new Date()

  return {
    actionId: String(doorAction.actionId),
    status,
    doorDeviceId: Number(doorAction.deviceId),
    durationMs: clampNumber((doorAction.params as any)?.durationMs, 300, 10_000, 3_000),
    at: at.toISOString(),
    expiresAt: expiresAt.toISOString(),
    pollAfterMs: status === 'pending' ? 500 : undefined,
    reason: error,
  }
}

function skipSummary(rule: AutomationRule, run: RuleRow, reason: string): TriggeredRun {
  return summarizeRun(run, rule, 'skipped', reason, [])
}

async function prepareRule(ctx: PrepareContext, rule: AutomationRule): Promise<PrepareResult> {
  const { input, timezone, traceId, receivedAt } = ctx
  const personId = input.personId ?? null

  const doorAction = rule.actions.find((action) => isDoorAction(action.type)) ?? null

  // 1) 最近开锁短路：同 (personId, doorDeviceId) 5s 内重复触发，返回上次 actionId+结果，不再建 run/投递
  if (doorAction && doorAction.deviceId && personId != null) {
    const cached = recentUnlockFor(personId, doorAction.deviceId)
    if (cached) {
      log.info('automation.unlock.short_circuit', {
        ruleId: rule.id,
        actionId: cached.actionId,
        doorDeviceId: doorAction.deviceId,
        traceId,
      })
      return {
        kind: 'short_circuit',
        summary: {
          runId: 0,
          ruleId: rule.id,
          ruleName: rule.name,
          status: 'skipped',
          reason: 'recent_unlock',
          actionIds: [cached.actionId],
        },
        unlock: entryToUnlockResult(cached),
      }
    }
  }

  // 2) 防御：门锁动作绝不允许由负向触发驱动（保存时已校验，这里双保险）
  if (doorAction && !isPositiveTrigger(input.type)) {
    log.error('automation.unlock.invalid_trigger_blocked', {
      ruleId: rule.id,
      triggerType: input.type,
      traceId,
    })
    const dedupeKey = dedupeKeyFor(rule, input)
    const inserted = await insertRunAndActions({
      ruleId: rule.id,
      ruleVersion: rule.version,
      ruleSnapshot: ruleSnapshotOf(rule),
      dedupeKey,
      triggerType: input.type,
      triggerRef: input.triggerRef ?? null,
      sourceDeviceId: input.sourceDeviceId ?? null,
      personId,
      status: 'skipped',
      reason: 'invalid_door_trigger',
      traceId,
      payload: { receivedAt: receivedAt.toISOString(), ...(input.payload ?? {}) },
      startedAt: receivedAt,
      actions: [],
    })
    if (inserted.run) {
      publishSkippedRun({
        run: inserted.run,
        ruleId: rule.id,
        sourceDeviceId: input.sourceDeviceId ?? null,
        deviceIds: [],
        fallbackReason: 'invalid_door_trigger',
      })
    }
    return {
      kind: 'skipped',
      summary: inserted.run
        ? skipSummary(rule, inserted.run, 'invalid_door_trigger')
        : { runId: 0, ruleId: rule.id, ruleName: rule.name, status: 'skipped', reason: 'invalid_door_trigger', actionIds: [] },
    }
  }

  return await withRuleLock(rule.id, async () => {
    // 3) 冷却
    if (rule.cooldownMs > 0) {
      const last = await lastExecutedAt(rule.id)
      if (isCooldownBlocked(rule.cooldownMs, last ? new Date(last) : null, receivedAt)) {
        return await persistSkipped(ctx, rule, 'cooldown')
      }
    }

    // 4) 每日上限（站点本地自然日）
    if (rule.maxRunsPerDay != null && rule.maxRunsPerDay > 0) {
      const today = await countRunsToday(rule.id, timezone, receivedAt)
      if (isDailyQuotaExceeded(rule.maxRunsPerDay, today)) {
        return await persistSkipped(ctx, rule, 'quota')
      }
    }

    // 5) 组装动作（设备一次查全）
    const deviceIds = rule.actions
      .map((action) => action.deviceId)
      .filter((id): id is number => typeof id === 'number' && Number.isInteger(id))
    const devices = await loadDevices(deviceIds)
    const ackTimeout = getUnlockAckTimeoutMs()

    const actions: PlannedAction[] = rule.actions.map((action, index) => {
      const type = action.type
      const deviceId = typeof action.deviceId === 'number' ? action.deviceId : null
      const device = deviceId != null ? devices.get(deviceId) ?? null : null
      const actionId = randomUUID()
      const ttl = ttlForAction(type, ackTimeout)
      const expiresAt = new Date(receivedAt.getTime() + ttl)
      const timeoutMs = actionTimeoutMs(action, type, ackTimeout)

      let invalidReason: string | null = null
      if (!ENGINE_ACTION_TYPES.has(type)) {
        invalidReason = 'unsupported_action'
      } else if (!device) {
        invalidReason = 'device_missing'
      } else if (!canDispatchAction(device, type)) {
        invalidReason = 'capability_mismatch'
      } else if (type === 'speaker.tts' && !(typeof action.params?.text === 'string' && action.params.text.trim())) {
        invalidReason = 'invalid_params'
      }

      return {
        seq: index + 1,
        actionId,
        type,
        deviceId,
        device,
        params: normalizeActionParams(type, action.params),
        raw: action,
        expiresAt,
        timeoutMs,
        invalidReason,
      }
    })

    const dedupeKey = dedupeKeyFor(rule, input)
    const payload = {
      receivedAt: receivedAt.toISOString(),
      decision: input.decision ?? null,
      reason: input.reason ?? null,
      method: input.method ?? null,
      direction: input.direction ?? null,
      level: input.level ?? null,
      irMode: input.irMode ?? null,
      ...(input.payload ?? {}),
    }

    const inserted = await insertRunAndActions({
      ruleId: rule.id,
      ruleVersion: rule.version,
      ruleSnapshot: ruleSnapshotOf(rule),
      dedupeKey,
      triggerType: input.type,
      triggerRef: input.triggerRef ?? null,
      sourceDeviceId: input.sourceDeviceId ?? null,
      personId,
      status: 'queued',
      reason: null,
      traceId,
      payload,
      startedAt: receivedAt,
      actions: actions.map((action) => ({
        seq: action.seq,
        deviceId: action.deviceId,
        actionId: action.actionId,
        type: action.type,
        params: action.params,
        status: action.invalidReason ? 'failed' : 'pending',
        error: action.invalidReason,
        expiresAt: action.invalidReason ? null : action.expiresAt,
      })),
    })

    if (inserted.deduped || !inserted.run) {
      // 唯一冲突 = 同一事件已经处理过（终端重试/WS 重连），返回已有结果
      const unlock = inserted.run ? await existingUnlockForRun(Number(inserted.run.id)) : null
      log.info('automation.run.deduped', {
        ruleId: rule.id,
        triggerRef: input.triggerRef ?? null,
        traceId,
      })
      return {
        kind: 'deduped',
        summary: inserted.run
          ? summarizeRun(inserted.run, rule, String(inserted.run.status), inserted.run.reason ?? null, [])
          : { runId: 0, ruleId: rule.id, ruleName: rule.name, status: 'skipped', reason: 'dedupe_conflict', actionIds: [] },
        unlock,
      }
    }

    // run 创建成功：登记实时流上下文（状态/原因在每次 finalizeRun 后发布）
    rememberRunContext({
      runId: Number(inserted.run.id),
      ruleId: rule.id,
      sourceDeviceId: input.sourceDeviceId ?? null,
      deviceIds: actions.map((action) => action.deviceId),
    })

    return {
      kind: 'planned',
      plan: {
        rule,
        runId: Number(inserted.run.id),
        actions,
        sourceDeviceId: input.sourceDeviceId ?? null,
        personId,
        traceId,
      },
    }
  })
}

/**
 * 事件级幂等键（设计 §6.2）：有 triggerRef 时稳定去重；
 * 没有事件 id 时退化为唯一键，即不做事件级去重。
 */
export function buildDedupeKey(ruleId: number, triggerRef: string | null | undefined): string {
  if (triggerRef) return `rule:${ruleId}:event:${triggerRef}`
  return `rule:${ruleId}:event:${randomUUID()}`
}

function dedupeKeyFor(rule: AutomationRule, input: TriggerAutomationInput): string {
  return buildDedupeKey(rule.id, input.triggerRef)
}

async function persistSkipped(
  ctx: PrepareContext,
  rule: AutomationRule,
  reason: 'cooldown' | 'quota',
): Promise<PrepareResult> {
  const { input, traceId, receivedAt } = ctx
  const inserted = await insertRunAndActions({
    ruleId: rule.id,
    ruleVersion: rule.version,
    ruleSnapshot: ruleSnapshotOf(rule),
    dedupeKey: dedupeKeyFor(rule, input),
    triggerType: input.type,
    triggerRef: input.triggerRef ?? null,
    sourceDeviceId: input.sourceDeviceId ?? null,
    personId: input.personId ?? null,
    status: 'skipped',
    reason,
    traceId,
    payload: { receivedAt: receivedAt.toISOString(), ...(input.payload ?? {}) },
    startedAt: receivedAt,
    actions: rule.actions.map((action, index) => ({
      seq: index + 1,
      deviceId: typeof action.deviceId === 'number' ? action.deviceId : null,
      actionId: randomUUID(),
      type: action.type,
      params: normalizeActionParams(action.type, action.params),
      status: 'skipped',
      error: reason,
      expiresAt: null,
    })),
  })

  const run = inserted.run
  if (run) {
    publishSkippedRun({
      run,
      ruleId: rule.id,
      sourceDeviceId: input.sourceDeviceId ?? null,
      deviceIds: rule.actions.map((action) => action.deviceId),
      fallbackReason: reason,
    })
  }
  return {
    kind: 'skipped',
    summary: run
      ? skipSummary(rule, run, reason)
      : { runId: 0, ruleId: rule.id, ruleName: rule.name, status: 'skipped', reason, actionIds: [] },
  }
}

// ---------------------------------------------------------------------------
// 投递：门锁（同步 ack）
// ---------------------------------------------------------------------------

interface DoorOutcome {
  unlock: UnlockResult
  actionStatus: ManualActionStatus
}

async function dispatchDoorAction(plan: RunPlan, action: PlannedAction): Promise<DoorOutcome> {
  const ackTimeout = getUnlockAckTimeoutMs()
  const device = action.device
  const doorDeviceId = action.deviceId ?? 0
  const receivedNow = new Date()
  const command: OutboundCommand = {
    id: action.actionId,
    type: action.type,
    deviceId: doorDeviceId,
    params: action.params,
    issuedAt: receivedNow.toISOString(),
    expiresAt: action.expiresAt.toISOString(),
    traceId: plan.traceId,
    requireAck: true,
    sig: device ? commandSignature(device, action) : undefined,
  }

  const unlockResult = (status: UnlockStatus, reason: string | null, at = new Date()): UnlockResult => ({
    actionId: action.actionId,
    status,
    doorDeviceId,
    durationMs: clampDoorDuration(action.type, action.params),
    at: at.toISOString(),
    expiresAt: action.expiresAt.toISOString(),
    pollAfterMs: status === 'pending' ? 500 : undefined,
    reason,
  })

  const finalize = async (outcome: DoorOutcome, actionPatch: Record<string, unknown>, commandStatus: string) => {
    await updateAction(action.actionId, actionPatch)
    await updateDeviceCommand(action.actionId, {
      status: commandStatus,
      ...(outcome.actionStatus === 'acked' ? { ackedAt: new Date() } : {}),
      error: outcome.unlock.reason,
    })
    await finalizeRun(plan.runId, { reason: outcome.unlock.reason })
    // 只有终态才唤醒长轮询：pending 不是结果，让终端继续等到 waitMs 结束或迟到 ack
    if (outcome.unlock.status !== 'pending') {
      notifyUnlockWaiters(action.actionId, {
        actionId: action.actionId,
        status: outcome.unlock.status,
        at: outcome.unlock.at,
        reason: outcome.unlock.reason,
      })
    }
    const recent = plan.personId != null
      ? recentUnlocks.get(recentKey(plan.personId, doorDeviceId))
      : null
    if (recent && recent.actionId === action.actionId) {
      recent.status = outcome.unlock.status
      recent.reason = outcome.unlock.reason
      recent.at = new Date(outcome.unlock.at)
    }
  }

  // 计划阶段就确定无法执行：设备缺失/能力不匹配/sig 不可用
  if (!device || action.invalidReason || !device.hmacSecretEnc) {
    const reason = action.invalidReason ?? 'missing_signing_key'
    const outcome: DoorOutcome = {
      unlock: unlockResult(reason === 'device_missing' ? 'unavailable' : 'failed', reason),
      actionStatus: 'failed',
    }
    await finalize(outcome, { status: 'failed', error: reason, attempts: 0 }, 'failed')
    return outcome
  }

  if (!command.sig) {
    const outcome: DoorOutcome = {
      unlock: unlockResult('failed', 'missing_signing_key'),
      actionStatus: 'failed',
    }
    await finalize(outcome, { status: 'failed', error: 'missing_signing_key', attempts: 0 }, 'failed')
    return outcome
  }

  await db.update(tables.automationRuns)
    .set({ status: 'running', startedAt: receivedNow })
    .where(eq(tables.automationRuns.id, plan.runId))
  await updateAction(action.actionId, { status: 'sent', dispatchedAt: receivedNow, attempts: 1, expiresAt: action.expiresAt })
  await upsertDeviceCommand({
    actionId: action.actionId,
    deviceId: doorDeviceId,
    command,
    expiresAt: action.expiresAt,
    status: 'sent',
  })

  // 先登记“正在开锁”，终端重试/并发触发在 ack 前也能短路到同一个 actionId
  if (plan.personId != null) {
    rememberRecentUnlock({
      actionId: action.actionId,
      personId: plan.personId,
      doorDeviceId,
      durationMs: clampDoorDuration(action.type, action.params),
      expiresAt: action.expiresAt,
      status: 'pending',
      at: receivedNow,
      reason: null,
    })
  }

  let channel
  try {
    channel = getDeviceChannel(device.transport)
  } catch (err) {
    const outcome: DoorOutcome = {
      unlock: unlockResult('unavailable', 'channel_unavailable'),
      actionStatus: 'failed',
    }
    log.warn('automation.unlock.channel_unavailable', {
      actionId: action.actionId,
      deviceId: doorDeviceId,
      message: (err as Error).message,
    })
    await finalize(outcome, { status: 'failed', error: 'channel_unavailable' }, 'failed')
    return outcome
  }

  // 门锁已知离线：立即 unavailable，不空等 ackTimeout
  if (!channel.isOnline(doorDeviceId)) {
    const outcome: DoorOutcome = {
      unlock: unlockResult('unavailable', 'unlock_offline'),
      actionStatus: 'failed',
    }
    await finalize(outcome, { status: 'failed', error: 'unavailable' }, 'failed')
    return outcome
  }

  try {
    const ack = await channel.request(doorDeviceId, command, ackTimeout, {
      onLateAck: (late) => {
        void handleLateDoorAck(action, plan, doorDeviceId, late)
      },
    })

    if (ack.ok) {
      const outcome: DoorOutcome = {
        unlock: unlockResult('unlocked', null, ack.at ? new Date(ack.at) : new Date()),
        actionStatus: 'acked',
      }
      await db.update(tables.devices).set({ lastSeenAt: new Date() }).where(eq(tables.devices.id, doorDeviceId))
      await finalize(outcome, {
        status: 'acked',
        ackedAt: new Date(),
        error: null,
        attempts: 1,
      }, 'acked')
      return outcome
    }

    const reason = ack.error || 'lock_nack'
    const outcome: DoorOutcome = {
      unlock: unlockResult('failed', reason, ack.at ? new Date(ack.at) : new Date()),
      actionStatus: 'failed',
    }
    await finalize(outcome, { status: 'failed', error: reason, attempts: 1 }, 'failed')
    return outcome
  } catch (err) {
    const code = err instanceof WsRequestError ? err.code : 'send_failed'

    if (code === 'offline' || code === 'closed' || code === 'unsupported') {
      const outcome: DoorOutcome = {
        unlock: unlockResult('unavailable', code === 'unsupported' ? 'channel_unavailable' : 'unlock_offline'),
        actionStatus: 'failed',
      }
      await finalize(outcome, { status: 'failed', error: 'unavailable', attempts: 1 }, 'failed')
      return outcome
    }

    if (code === 'expired') {
      const outcome: DoorOutcome = {
        unlock: unlockResult('unknown', 'command_expired'),
        actionStatus: 'expired',
      }
      await finalize(outcome, { status: 'expired', error: 'command_expired', attempts: 1 }, 'expired')
      return outcome
    }

    if (code === 'timeout') {
      // 超时不是失败：返回 pending，等长轮询/迟到 ack/门磁收尾
      const outcome: DoorOutcome = {
        unlock: unlockResult('pending', 'ack_timeout'),
        actionStatus: 'timed_out',
      }
      await finalize(outcome, { status: 'timed_out', error: 'ack_timeout', attempts: 1 }, 'timed_out')
      return outcome
    }

    // 背压/发送失败：没有可靠送到，按 failed 处理（不是“门开了但没 ack”）
    const outcome: DoorOutcome = {
      unlock: unlockResult('failed', code),
      actionStatus: 'failed',
    }
    log.warn('automation.unlock.dispatch_failed', {
      actionId: action.actionId,
      deviceId: doorDeviceId,
      code,
    })
    await finalize(outcome, { status: 'failed', error: code, attempts: 1 }, 'failed')
    return outcome
  }
}

/** 迟到 ack：更新后台（partial late_ack），但绝不再改写已返回终端的 pending */
async function handleLateDoorAck(
  action: PlannedAction,
  plan: RunPlan,
  doorDeviceId: number,
  ack: CommandAck,
) {
  try {
    if (ack.ok) {
      await updateAction(action.actionId, {
        status: 'acked',
        ackedAt: new Date(),
        error: 'late_ack',
      })
      await updateDeviceCommand(action.actionId, { status: 'acked', ackedAt: new Date(), error: 'late_ack' })
      // 迟到 ack 不改写终端已看到的 pending，但后台要如实记 partial(late_ack)
      await finalizeRun(plan.runId, { reason: 'late_ack', forceStatus: 'partial' })
      const at = ack.at ? new Date(ack.at) : new Date()
      notifyUnlockWaiters(action.actionId, {
        actionId: action.actionId,
        status: 'unlocked',
        at: at.toISOString(),
        reason: null,
      })
      if (plan.personId != null) {
        const recent = recentUnlocks.get(recentKey(plan.personId, doorDeviceId))
        if (recent && recent.actionId === action.actionId) {
          recent.status = 'unlocked'
          recent.reason = null
          recent.at = at
        }
      }
      log.warn('automation.unlock.late_ack', {
        actionId: action.actionId,
        deviceId: doorDeviceId,
      })
    } else {
      const reason = ack.error || 'lock_nack'
      await updateAction(action.actionId, { status: 'failed', error: reason })
      await updateDeviceCommand(action.actionId, { status: 'failed', error: reason })
      await finalizeRun(plan.runId, { reason })
      const at = ack.at ? new Date(ack.at) : new Date()
      notifyUnlockWaiters(action.actionId, {
        actionId: action.actionId,
        status: 'failed',
        at: at.toISOString(),
        reason,
      })
      if (plan.personId != null) {
        const recent = recentUnlocks.get(recentKey(plan.personId, doorDeviceId))
        if (recent && recent.actionId === action.actionId) {
          recent.status = 'failed'
          recent.reason = reason
          recent.at = at
        }
      }
    }
  } catch (err) {
    log.warn('automation.unlock.late_ack_update_failed', {
      actionId: action.actionId,
      message: (err as Error).message,
    })
  }
}

// ---------------------------------------------------------------------------
// 投递：灯 / 音响 / 屏（异步，不阻塞回执）
// ---------------------------------------------------------------------------

async function markAsyncActionFailed(action: PlannedAction, plan: RunPlan, reason: string) {
  try {
    await updateAction(action.actionId, { status: 'failed', error: reason })
    await finalizeRun(plan.runId, { reason })
  } catch (err) {
    log.warn('automation.action.update_failed', {
      actionId: action.actionId,
      message: (err as Error).message,
    })
  }
}

function dispatchAsyncAction(plan: RunPlan, action: PlannedAction) {
  void (async () => {
    const device = action.device
    if (!device || action.invalidReason) {
      await markAsyncActionFailed(action, plan, action.invalidReason ?? 'device_missing')
      return
    }
    if (!device.hmacSecretEnc) {
      await markAsyncActionFailed(action, plan, 'missing_signing_key')
      return
    }

    let channel
    try {
      channel = getDeviceChannel(device.transport)
    } catch {
      await markAsyncActionFailed(action, plan, 'channel_unavailable')
      return
    }

    const now = new Date()
    const command: OutboundCommand = {
      id: action.actionId,
      type: action.type,
      deviceId: action.deviceId!,
      params: action.params,
      issuedAt: now.toISOString(),
      expiresAt: action.expiresAt.toISOString(),
      traceId: plan.traceId,
      requireAck: false,
      sig: commandSignature(device, action),
    }

    if (!channel.isOnline(action.deviceId!)) {
      await markAsyncActionFailed(action, plan, 'unavailable')
      return
    }

    try {
      await updateAction(action.actionId, { status: 'sent', dispatchedAt: now, attempts: 1 })
      await upsertDeviceCommand({
        actionId: action.actionId,
        deviceId: action.deviceId!,
        command,
        expiresAt: action.expiresAt,
        status: 'sent',
      })
      channel.send(action.deviceId!, command, {
        onAck: (ack, meta) => {
          void (async () => {
            try {
              if (ack.ok) {
                await updateAction(action.actionId, {
                  status: 'acked',
                  ackedAt: new Date(),
                  error: meta.late ? 'late_ack' : null,
                })
                await updateDeviceCommand(action.actionId, { status: 'acked', ackedAt: new Date() })
              } else {
                const reason = ack.error || 'device_nack'
                await updateAction(action.actionId, { status: 'failed', error: reason })
                await updateDeviceCommand(action.actionId, { status: 'failed', error: reason })
              }
              await finalizeRun(plan.runId, meta.late
                ? { reason: 'late_ack', forceStatus: 'partial' }
                : {})
            } catch (err) {
              log.warn('automation.action.ack_update_failed', {
                actionId: action.actionId,
                message: (err as Error).message,
              })
            }
          })()
        },
        onTimeout: () => {
          void (async () => {
            try {
              await updateAction(action.actionId, { status: 'timed_out', error: 'ack_timeout' })
              await updateDeviceCommand(action.actionId, { status: 'timed_out', error: 'ack_timeout' })
              await finalizeRun(plan.runId, { reason: 'ack_timeout' })
            } catch (err) {
              log.warn('automation.action.timeout_update_failed', {
                actionId: action.actionId,
                message: (err as Error).message,
              })
            }
          })()
        },
      })
      await markRunRunning(plan.runId)
    } catch (err) {
      const code = err instanceof WsRequestError ? err.code : 'send_failed'
      await markAsyncActionFailed(action, plan, code)
    }
  })()
}

// ---------------------------------------------------------------------------
// 主入口：触发
// ---------------------------------------------------------------------------

export async function triggerAutomation(input: TriggerAutomationInput): Promise<TriggerAutomationResult> {
  const empty: TriggerAutomationResult = { matched: false, deduped: false, unlock: null, runs: [] }
  const receivedAt = input.receivedAt ?? new Date()
  const traceId = input.traceId || currentTrace()?.traceId || newTraceId()

  if (!P0_TRIGGER_TYPES.has(input.type)) {
    log.info('automation.trigger.unsupported', { triggerType: input.type, traceId })
    return empty
  }

  try {
    const rules = await loadEnabledRules(input.type)
    if (rules.length === 0) {
      log.info('automation.trigger.no_rules', {
        triggerType: input.type,
        sourceDeviceId: input.sourceDeviceId ?? null,
        traceId,
      })
      return empty
    }

    const person = input.personId != null ? await loadPersonInfo(input.personId) : null
    const sourceDevice = input.sourceDeviceId != null ? await loadDevice(input.sourceDeviceId) : null
    const timezone = await resolveSiteTimezone(sourceDevice?.siteId ?? null)
    const event = buildEvent(input, receivedAt)

    const { matched, reasons } = matchRules({ trigger: event, rules, person, defaultTz: timezone })
    if (matched.length === 0) {
      log.info('automation.trigger.no_match', {
        triggerType: input.type,
        sourceDeviceId: input.sourceDeviceId ?? null,
        personId: input.personId ?? null,
        traceId,
        reasons: reasons.filter((reason) => !reason.matched).slice(0, 10),
      })
      return empty
    }

    log.info('automation.trigger.matched', {
      triggerType: input.type,
      sourceDeviceId: input.sourceDeviceId ?? null,
      personId: input.personId ?? null,
      traceId,
      ruleIds: matched.map((rule) => rule.id),
    })

    const ctx: PrepareContext = {
      input,
      event,
      person,
      timezone,
      traceId,
      receivedAt,
    }

    const plans: RunPlan[] = []
    const summaries: TriggeredRun[] = []
    // 按 ruleId 收集开锁结果：回执只返回优先级最高的那条规则的结果
    const unlockByRule = new Map<number, UnlockResult>()
    let deduped = false

    for (const rule of matched) {
      const prepared = await prepareRule(ctx, rule)
      switch (prepared.kind) {
        case 'planned':
          plans.push(prepared.plan)
          break
        case 'skipped':
          summaries.push(prepared.summary)
          break
        case 'deduped':
          deduped = true
          summaries.push(prepared.summary)
          if (prepared.unlock) unlockByRule.set(rule.id, prepared.unlock)
          break
        case 'short_circuit':
          summaries.push(prepared.summary)
          unlockByRule.set(rule.id, prepared.unlock)
          break
      }
    }

    if (plans.length > 0) {
      // 1) 先同步投递门锁动作并等待 ack；灯/音响并行、不 await
      const doorEntries: Array<{ plan: RunPlan; action: PlannedAction; promise: Promise<DoorOutcome> }> = []
      for (const plan of plans) {
        for (const action of plan.actions) {
          if (action.invalidReason) continue
          if (isDoorAction(action.type)) {
            doorEntries.push({ plan, action, promise: dispatchDoorAction(plan, action) })
          } else {
            dispatchAsyncAction(plan, action)
          }
        }
      }

      const settled = await Promise.allSettled(doorEntries.map((entry) => entry.promise))
      for (let index = 0; index < doorEntries.length; index++) {
        const result = settled[index]
        const ruleId = doorEntries[index].plan.rule.id
        if (result.status === 'fulfilled' && !unlockByRule.has(ruleId)) {
          unlockByRule.set(ruleId, result.value.unlock)
        }
      }

      // 2) 给每个 run 一个初始汇总（灯/音响可能还在 running，后续回调会再更新）
      for (const plan of plans) {
        try {
          const status = await finalizeRun(plan.runId, {})
          const rows: RuleRow[] = await db
            .select({ status: tables.automationRuns.status, reason: tables.automationRuns.reason })
            .from(tables.automationRuns)
            .where(eq(tables.automationRuns.id, plan.runId))
            .limit(1)
          summaries.push(summarizeRun(
            { id: plan.runId },
            plan.rule,
            String(rows[0]?.status ?? status),
            rows[0]?.reason ?? null,
            plan.actions.map((action) => action.actionId),
          ))
        } catch (err) {
          log.warn('automation.run.summary_failed', {
            runId: plan.runId,
            message: (err as Error).message,
          })
        }
      }
    }

    // 3) 回执里的 unlock 取优先级最高的门锁结果；没有门锁动作则为 null
    let unlock: UnlockResult | null = null
    for (const rule of matched) {
      const result = unlockByRule.get(rule.id)
      if (result) {
        unlock = result
        break
      }
    }

    return {
      matched: true,
      deduped,
      unlock,
      runs: summaries,
    }
  } catch (err) {
    // 联动失败不能把识别回执打挂：记录错误（不带解锁结果/人员姓名）后返回未命中
    log.error('automation.trigger.failed', {
      triggerType: input.type,
      traceId,
      message: (err as Error).message,
    })
    return empty
  }
}

// ---------------------------------------------------------------------------
// 后台手动动作（admin）
// ---------------------------------------------------------------------------

export async function executeManualAction(input: ManualActionInput): Promise<ManualActionResult> {
  // createError 由 Nitro 自动导入（与 device.ts 一致）；不在 utils 里硬 import h3，
  // 这样纯函数单测可以直接动态导入本模块。
  if (!isManualActionSupported(input.type)) {
    throw createError({ statusCode: 400, message: `不支持手动执行的动作：${input.type}` })
  }

  const device = await loadDevice(input.deviceId)
  if (!device) {
    throw createError({ statusCode: 404, message: '目标设备不存在' })
  }

  const binding = validateActionBinding({
    triggerType: 'manual',
    actionType: input.type,
    device: {
      id: device.id,
      kind: device.kind,
      capabilities: device.capabilities ?? null,
      status: device.status,
    },
  })
  // 老设备 capabilities 可能为空：运行时按 kind 宽松放行，但 kind/状态不对必须拒绝
  if (!canDispatchAction({
    id: device.id,
    kind: device.kind,
    capabilities: device.capabilities ?? null,
    status: device.status,
  }, input.type)) {
    throw createError({
      statusCode: 400,
      message: binding.errors[0] || '动作与目标设备能力不匹配',
      data: { code: 'action_not_allowed', errors: binding.errors },
    })
  }

  if (isDoorAction(input.type)) {
    const duration = Number(input.params?.durationMs)
    if (input.params?.durationMs !== undefined && Number.isFinite(duration)) {
      const max = input.type === 'door.hold' ? 3_600_000 : 10_000
      if (duration < 300 || duration > max) {
        throw createError({ statusCode: 400, message: `durationMs 必须在 300–${max} 之间` })
      }
    }
  }

  const now = new Date()
  const traceId = input.traceId || currentTrace()?.traceId || newTraceId()
  const ackTimeout = getUnlockAckTimeoutMs()
  const ttl = ttlForAction(input.type, ackTimeout)
  const expiresAt = new Date(now.getTime() + ttl)
  const actionId = randomUUID()
  const params = normalizeActionParams(input.type, input.params)
  const dedupeKey = `manual:${randomUUID()}`

  const inserted = await insertRunAndActions({
    ruleId: null,
    ruleVersion: null,
    ruleSnapshot: null,
    dedupeKey,
    triggerType: 'manual',
    triggerRef: null,
    sourceDeviceId: null,
    personId: null,
    status: 'running',
    reason: null,
    traceId,
    payload: {
      manual: true,
      actorId: input.actorId,
      reason: input.reason,
      actionType: input.type,
      deviceId: input.deviceId,
      receivedAt: now.toISOString(),
    },
    startedAt: now,
    actions: [{
      seq: 1,
      deviceId: input.deviceId,
      actionId,
      type: input.type,
      params,
      status: 'pending',
      error: null,
      expiresAt,
    }],
  })

  if (!inserted.run) {
    throw createError({ statusCode: 409, message: '手动动作创建失败，请重试' })
  }
  const runId = Number(inserted.run.id)

  // 后台手动动作同样进实时流：run 本身没有规则/来源设备，动作目标就是 deviceIds
  rememberRunContext({
    runId,
    ruleId: null,
    sourceDeviceId: null,
    deviceIds: [input.deviceId],
  })

  log.info('automation.manual.started', {
    runId,
    actionId,
    deviceId: input.deviceId,
    type: input.type,
    actorId: input.actorId,
    traceId,
  })

  const plan: RunPlan = {
    rule: {
      id: 0,
      siteId: device.siteId ?? null,
      name: 'manual',
      enabled: true,
      priority: 0,
      trigger: { type: 'manual' },
      conditions: [],
      actions: [],
      cooldownMs: 0,
      maxRunsPerDay: null,
      stopOnError: false,
      version: 0,
      createdBy: null,
      updatedBy: null,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    },
    runId,
    actions: [],
    sourceDeviceId: null,
    personId: null,
    traceId,
  }

  const action: PlannedAction = {
    seq: 1,
    actionId,
    type: input.type,
    deviceId: input.deviceId,
    device,
    params,
    raw: { type: input.type, deviceId: input.deviceId, params },
    expiresAt,
    timeoutMs: isDoorAction(input.type) ? ackTimeout : clampNumber(3000, 500, 10_000, 3_000),
    invalidReason: null,
  }

  if (isDoorAction(input.type)) {
    const outcome = await dispatchDoorAction(plan, action)
    const status = await finalizeRun(runId, { reason: outcome.unlock.reason })
    return {
      runId,
      actionId,
      status,
      actionStatus: outcome.actionStatus,
      unlock: outcome.unlock,
      reason: outcome.unlock.reason,
    }
  }

  // 灯/音响/屏：后台手动动作也等一次 ack，便于返回成功/失败
  const status = await dispatchManualNonDoor(plan, action)
  const actionRows: RuleRow[] = await db
    .select({ status: tables.automationRunActions.status, error: tables.automationRunActions.error })
    .from(tables.automationRunActions)
    .where(eq(tables.automationRunActions.actionId, actionId))
    .limit(1)
  const actionStatus = mapActionStatus(String(actionRows[0]?.status ?? 'failed'))

  return {
    runId,
    actionId,
    status,
    actionStatus,
    unlock: null,
    reason: actionRows[0]?.error ? String(actionRows[0].error) : null,
  }
}

function mapActionStatus(status: string): ManualActionStatus {
  if (status === 'acked') return 'acked'
  if (status === 'timed_out') return 'timed_out'
  if (status === 'expired') return 'expired'
  return 'failed'
}

async function dispatchManualNonDoor(plan: RunPlan, action: PlannedAction): Promise<AutomationRunStatus> {
  const device = action.device
  const deviceId = action.deviceId!
  const now = new Date()
  const command: OutboundCommand = {
    id: action.actionId,
    type: action.type,
    deviceId,
    params: action.params,
    issuedAt: now.toISOString(),
    expiresAt: action.expiresAt.toISOString(),
    traceId: plan.traceId,
    requireAck: true,
    sig: device ? commandSignature(device, action) : undefined,
  }

  let channel
  try {
    channel = getDeviceChannel(device?.transport)
  } catch {
    await updateAction(action.actionId, { status: 'failed', error: 'channel_unavailable' })
    return finalizeRun(plan.runId, { reason: 'channel_unavailable' })
  }

  await updateAction(action.actionId, { status: 'sent', dispatchedAt: now, attempts: 1 })
  await upsertDeviceCommand({ actionId: action.actionId, deviceId, command, expiresAt: action.expiresAt, status: 'sent' })

  try {
    const ack = await channel.request(deviceId, command, action.timeoutMs)
    if (ack.ok) {
      await updateAction(action.actionId, { status: 'acked', ackedAt: new Date(), error: null })
      await updateDeviceCommand(action.actionId, { status: 'acked', ackedAt: new Date() })
    } else {
      const reason = ack.error || 'device_nack'
      await updateAction(action.actionId, { status: 'failed', error: reason })
      await updateDeviceCommand(action.actionId, { status: 'failed', error: reason })
    }
  } catch (err) {
    const code = err instanceof WsRequestError ? err.code : 'send_failed'
    if (code === 'timeout') {
      await updateAction(action.actionId, { status: 'timed_out', error: 'ack_timeout' })
      await updateDeviceCommand(action.actionId, { status: 'timed_out', error: 'ack_timeout' })
    } else if (code === 'expired') {
      await updateAction(action.actionId, { status: 'expired', error: 'command_expired' })
      await updateDeviceCommand(action.actionId, { status: 'expired', error: 'command_expired' })
    } else {
      await updateAction(action.actionId, { status: 'failed', error: code })
      await updateDeviceCommand(action.actionId, { status: 'failed', error: code })
    }
  }

  return finalizeRun(plan.runId, {})
}

// ---------------------------------------------------------------------------
// 状态查询 / 过期清理（unlock-status + 插件）
// ---------------------------------------------------------------------------

export interface UnlockStatusLookup {
  actionId: string
  status: UnlockStatus
  at: string
  reason: string | null
  expiresAt: Date
  gone: boolean
  runId: number
}

/** GET /api/device/unlock-status 用：校验 run.sourceDeviceId 与当前设备一致 */
export async function readUnlockStatus(
  actionId: string,
  sourceDeviceId: number,
): Promise<UnlockStatusLookup | null> {
  const rows: RuleRow[] = await db
    .select({
      action: tables.automationRunActions,
      runId: tables.automationRuns.id,
      sourceDeviceId: tables.automationRuns.sourceDeviceId,
    })
    .from(tables.automationRunActions)
    .innerJoin(tables.automationRuns, eq(tables.automationRunActions.runId, tables.automationRuns.id))
    .where(eq(tables.automationRunActions.actionId, actionId))
    .limit(1)

  const row = rows[0]
  if (!row) return null
  // 只允许发起该 action 的终端查询，避免跨设备探测
  if (row.sourceDeviceId == null || Number(row.sourceDeviceId) !== sourceDeviceId) return null

  const action = row.action
  const now = Date.now()
  const expiresAt = action.expiresAt ? new Date(action.expiresAt) : new Date(now + DOOR_TTL_MS)
  const error = action.error ? String(action.error) : null
  const gone = now > expiresAt.getTime() + 30_000

  let status = actionStatusToUnlockStatus(String(action.status), error)
  // 过了 expiresAt 仍未确认 → unknown（pending 不能无限挂着）
  if (status === 'pending' && now > expiresAt.getTime()) {
    status = 'unknown'
  }

  const at = action.ackedAt
    ? new Date(action.ackedAt)
    : action.dispatchedAt
      ? new Date(action.dispatchedAt)
      : new Date()

  return {
    actionId,
    status,
    at: at.toISOString(),
    reason: status === 'pending' && !error ? null : error,
    expiresAt,
    gone,
    runId: Number(row.runId),
  }
}

/**
 * 插件定时清理：过期的 pending/sent action 收尾为 timed_out/expired，
 * 门锁结果按 unknown 处理（没有门磁就不谎报成功/失败）。
 */
export async function sweepAutomation(limit = 50): Promise<number> {
  const now = new Date()
  const candidates: RuleRow[] = await db
    .select()
    .from(tables.automationRunActions)
    .where(and(
      inArray(tables.automationRunActions.status, ['pending', 'sent']),
      isNotNull(tables.automationRunActions.expiresAt),
    ))
    .orderBy(asc(tables.automationRunActions.expiresAt))
    .limit(limit * 4)

  // 时间比较放到 JS 里，避免把 Date 直接绑进原生 SQL（SQLite/PG 行为不同）
  const rows = candidates
    .filter((row) => row.expiresAt != null && new Date(row.expiresAt).getTime() < now.getTime())
    .slice(0, limit)

  let touched = 0
  for (const row of rows) {
    const isDoor = isDoorAction(String(row.type))
    try {
      await updateAction(String(row.actionId), isDoor
        ? { status: 'timed_out', error: 'ack_timeout' }
        : { status: 'expired', error: 'expired' })
      if (row.deviceId != null) {
        await updateDeviceCommand(String(row.actionId), isDoor
          ? { status: 'timed_out', error: 'ack_timeout' }
          : { status: 'expired', error: 'expired' })
      }
      await finalizeRun(Number(row.runId), { reason: isDoor ? 'no_confirmation' : 'expired' })
      if (isDoor) {
        notifyUnlockWaiters(String(row.actionId), {
          actionId: String(row.actionId),
          status: 'unknown',
          at: new Date().toISOString(),
          reason: 'no_confirmation',
        })
      }
      touched++
    } catch (err) {
      log.warn('automation.sweep.action_failed', {
        actionId: row.actionId,
        message: (err as Error).message,
      })
    }
  }

  pruneRecentUnlocks()
  return touched
}

/**
 * 进程重启恢复：不重放开锁（过期即丢弃，避免重启后突然开门）。
 * 残留 queued/running 一律 expired(process_restart)，在运行记录里可解释。
 */
export async function recoverAutomationRuns(): Promise<number> {
  const now = new Date()
  try {
    const stale: RuleRow[] = await db
      .select({ id: tables.automationRuns.id })
      .from(tables.automationRuns)
      .where(inArray(tables.automationRuns.status, ['queued', 'running']))
      .limit(1_000)

    if (stale.length === 0) return 0
    const ids = stale.map((row) => Number(row.id))

    await db.update(tables.automationRunActions)
      .set({ status: 'expired', error: 'process_restart' })
      .where(and(
        inArray(tables.automationRunActions.runId, ids),
        inArray(tables.automationRunActions.status, ['pending', 'sent']),
      ))
    await db.update(tables.automationRuns)
      .set({ status: 'expired', reason: 'process_restart', finishedAt: now })
      .where(inArray(tables.automationRuns.id, ids))

    log.warn('automation.recovery.expired_restart_runs', { count: ids.length })
    return ids.length
  } catch (err) {
    // 迁移尚未执行时表可能不存在：只告警，不阻塞启动
    log.warn('automation.recovery.failed', { message: (err as Error).message })
    return 0
  }
}
