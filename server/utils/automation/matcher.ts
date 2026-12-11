/**
 * 规则匹配器（纯函数）。
 *
 * `matchRules({ trigger, rules, person, defaultTz })` 把一次触发事件与候选规则做匹配：
 * - 先看 trigger.type / trigger.params 是否命中；
 * - 再按顺序求值 conditions（time.window / person.match / direction / device.state）；
 * - 返回按 priority DESC, id ASC 排序的命中规则，以及每条规则命中/不命中的原因
 *   （管理端「试运行」直接复用同一套原因）。
 *
 * 时间语义（设计 §5.2）：
 * - 用**服务端接收时间**（AutomationEvent.receivedAt）求值，不用设备上报的 occurredAt；
 * - time.window 按时区（tz，缺省 defaultTz）计算本地星期/分钟，支持跨零点；
 * - 跨零点时，凌晨那一段归属于窗口开始的那一天：
 *   例如 days=[5]、22:00–06:00，周六 02:00 命中（周五晚的窗口），周六 23:00 不命中。
 *
 * 安全默认：条件无法求值（缺 person 信息、缺 direction、缺 device.state）一律视为不命中，
 * 避免“数据缺失 → 放行”把门打开。
 */
import type {
  AutomationCondition,
  AutomationRule,
  AutomationTrigger,
  AutomationTriggerType,
} from '../../../shared/automation'

/** 触发事件：由引擎从设备请求构造，receivedAt 是服务端收到的时间 */
export interface AutomationEvent {
  type: AutomationTriggerType
  /** 触发来源终端 */
  sourceDeviceId?: number | null
  personId?: number | null
  /** 服务端接收时间；缺省为当前时间（引擎始终显式传入） */
  receivedAt?: Date
  decision?: 'match' | 'no_match' | null
  reason?: string | null
  /** access.verified 的验证方式（card/pin/face/qr/other/unknown，见 events.post 归一化） */
  method?: string | null
  direction?: 'in' | 'out' | null
  level?: 'L1' | 'L2' | null
  irMode?: 'off' | 'optional' | 'required' | null
  durationMs?: number | null
  actorId?: number | null
  /** schedule.tick 用（P2） */
  cron?: string | null
  /** person.match 的补充信息；引擎会从 persons.meta.tags 提取 */
  tags?: string[]
  department?: string | null
  /** device.state 条件的当前状态快照（P2） */
  deviceStates?: Record<number, 'on' | 'off'>
}

export interface AutomationPersonInfo {
  id: number
  department?: string | null
  tags?: string[]
}

export interface RuleEvaluation {
  ruleId: number
  ruleName: string
  matched: boolean
  /** matched | disabled | trigger_type_mismatch | trigger_params_mismatch | condition_failed:{type} */
  reason: string
}

export interface MatchRulesInput {
  trigger: AutomationEvent
  rules: AutomationRule[]
  person?: AutomationPersonInfo | null
  defaultTz?: string
}

export interface MatchRulesResult {
  /** 命中的规则，已按 priority DESC, id ASC 排序 */
  matched: AutomationRule[]
  /** 每条候选规则的求值结果（含未命中原因），按入参顺序 */
  reasons: RuleEvaluation[]
}

const DEFAULT_TZ = 'Asia/Shanghai'
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const WEEKDAYS: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

function parseMinutes(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const match = TIME_RE.exec(value.trim())
  if (!match) return null
  return Number(match[1]) * 60 + Number(match[2])
}

function normalizeDays(days: unknown): number[] | null {
  if (!Array.isArray(days)) return null
  const result = days
    .map((day) => Number(day))
    .filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
  return result.length > 0 ? result : null
}

interface ZonedClock {
  weekday: number
  minutes: number
}

/**
 * 某个时刻在指定时区的“本地星期几 + 当天第几分钟”。
 * 时区非法时回退 defaultTz，再回退 UTC，绝不抛异常。
 */
function zonedClock(date: Date, timeZone: string, fallbackTz: string): ZonedClock {
  for (const tz of [timeZone, fallbackTz, 'UTC']) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(date)

      let weekday: number | null = null
      let hour: number | null = null
      let minute: number | null = null
      for (const part of parts) {
        if (part.type === 'weekday') weekday = WEEKDAYS[part.value] ?? null
        if (part.type === 'hour') hour = Number(part.value)
        if (part.type === 'minute') minute = Number(part.value)
      }
      if (weekday === null || hour === null || minute === null) continue
      // 少数 ICU 版本会给出 24 点，按 0 点处理
      const normalizedHour = hour === 24 ? 0 : hour
      return { weekday, minutes: normalizedHour * 60 + minute }
    } catch {
      // 非法时区，试下一个
    }
  }
  return {
    weekday: date.getUTCDay(),
    minutes: date.getUTCHours() * 60 + date.getUTCMinutes(),
  }
}

/**
 * time.window 求值。params：
 * - tz：时区，缺省用 defaultTz；
 * - days：0=周日 … 6=周六，缺省=每天；
 * - from / to：本地 HH:mm，from > to 表示跨零点；
 * - 只给 from：从该时刻到当天结束；只给 to：从当天 0 点到该时刻。
 */
export function evaluateTimeWindow(
  params: Record<string, unknown> | undefined | null,
  now: Date,
  defaultTz: string = DEFAULT_TZ,
): boolean {
  const tz = typeof params?.tz === 'string' && params.tz.trim() ? params.tz.trim() : defaultTz
  const clock = zonedClock(now, tz, defaultTz)

  const days = normalizeDays(params?.days)
  const from = parseMinutes(params?.from)
  const to = parseMinutes(params?.to)

  if (from === null && to === null) {
    return days ? days.includes(clock.weekday) : true
  }

  // 只给 from：from → 24:00
  if (from !== null && to === null) {
    if (clock.minutes < from) return false
    return days ? days.includes(clock.weekday) : true
  }

  // 只给 to：00:00 → to
  if (from === null && to !== null) {
    if (clock.minutes >= to) return false
    return days ? days.includes(clock.weekday) : true
  }

  if (from === null || to === null) return false

  if (from === to) {
    // 起止相同视为全天
    return days ? days.includes(clock.weekday) : true
  }

  if (from < to) {
    // 普通窗口：同一天内 [from, to)
    if (clock.minutes < from || clock.minutes >= to) return false
    return days ? days.includes(clock.weekday) : true
  }

  // 跨零点：22:00–06:00
  if (clock.minutes >= from) {
    // 窗口开始段，归属当天
    return days ? days.includes(clock.weekday) : true
  }
  if (clock.minutes < to) {
    // 窗口结束段（凌晨），归属前一天
    if (!days) return true
    const previousDay = (clock.weekday + 6) % 7
    return days.includes(previousDay)
  }
  return false
}

/** person.match：人群/部门/标签，任一维度命中即在该维度通过；多个维度之间是 AND */
export function evaluatePersonMatch(
  params: Record<string, unknown> | undefined | null,
  event: AutomationEvent,
  person?: AutomationPersonInfo | null,
): boolean {
  const personIds = Array.isArray(params?.personIds)
    ? params!.personIds.map((id) => Number(id)).filter((id) => Number.isInteger(id))
    : []
  const departments = Array.isArray(params?.departments)
    ? params!.departments.filter((d): d is string => typeof d === 'string' && d.trim() !== '').map((d) => d.trim())
    : []
  const tags = Array.isArray(params?.tags)
    ? params!.tags.filter((t): t is string => typeof t === 'string' && t.trim() !== '').map((t) => t.trim())
    : []

  if (personIds.length === 0 && departments.length === 0 && tags.length === 0) return true

  const personId = event.personId ?? person?.id ?? null
  if (personId === null) return false
  if (personIds.length > 0 && !personIds.includes(personId)) return false

  if (departments.length > 0) {
    const department = (person?.department ?? event.department ?? '').trim()
    if (!department || !departments.includes(department)) return false
  }

  if (tags.length > 0) {
    const personTags = new Set(
      (person?.tags ?? event.tags ?? [])
        .filter((tag): tag is string => typeof tag === 'string')
        .map((tag) => tag.trim()),
    )
    if (!tags.some((tag) => personTags.has(tag))) return false
  }

  return true
}

export interface ConditionContext {
  event: AutomationEvent
  person?: AutomationPersonInfo | null
  defaultTz: string
  now: Date
}

/** 单个条件求值；未知条件类型一律不命中（fail-closed） */
export function evaluateCondition(
  condition: AutomationCondition,
  ctx: ConditionContext,
): boolean {
  const params = (condition.params ?? {}) as Record<string, unknown>

  switch (condition.type) {
    case 'time.window':
      return evaluateTimeWindow(params, ctx.now, ctx.defaultTz)

    case 'person.match':
      return evaluatePersonMatch(params, ctx.event, ctx.person)

    case 'direction': {
      const direction = params.direction
      if (direction !== 'in' && direction !== 'out') return false
      return ctx.event.direction === direction
    }

    case 'device.state': {
      const deviceId = Number(params.deviceId)
      const state = params.state
      if (!Number.isInteger(deviceId) || deviceId <= 0) return false
      if (state !== 'on' && state !== 'off') return false
      return ctx.event.deviceStates?.[deviceId] === state
    }

    default:
      return false
  }
}

/** 触发类型 + 触发参数是否命中（trigger.params 省略 = 该类型全部命中） */
export function isTriggerMatched(trigger: AutomationTrigger, event: AutomationEvent): boolean {
  if (!trigger || trigger.type !== event.type) return false

  const params = (trigger.params ?? {}) as Record<string, unknown>

  const checks: Array<[unknown, unknown]> = [
    [params.terminalDeviceId, event.sourceDeviceId],
    [params.personId, event.personId],
    [params.decision, event.decision],
    [params.reason, event.reason],
    [params.method, event.method],
    [params.direction, event.direction],
    [params.level, event.level],
    [params.irMode, event.irMode],
    [params.durationMs, event.durationMs],
    [params.actorId, event.actorId],
    [params.cron, event.cron],
  ]

  for (const [expected, actual] of checks) {
    if (expected === undefined || expected === null) continue
    if (expected !== actual) return false
  }

  return true
}

function compareRules(a: AutomationRule, b: AutomationRule): number {
  if (b.priority !== a.priority) return b.priority - a.priority
  return a.id - b.id
}

/** 主入口：返回命中的规则与每条规则的求值原因 */
export function matchRules(input: MatchRulesInput): MatchRulesResult {
  const now = input.trigger.receivedAt ?? new Date()
  const defaultTz = input.defaultTz || DEFAULT_TZ
  const event: AutomationEvent = { ...input.trigger, receivedAt: now }
  const ctx: ConditionContext = {
    event,
    person: input.person ?? null,
    defaultTz,
    now,
  }

  const evaluated: Array<{ rule: AutomationRule; evaluation: RuleEvaluation }> = []

  for (const rule of input.rules) {
    let reason = 'matched'

    if (!rule.enabled) {
      reason = 'disabled'
    } else if (!isTriggerMatched(rule.trigger, event)) {
      reason = rule.trigger?.type === event.type ? 'trigger_params_mismatch' : 'trigger_type_mismatch'
    } else {
      for (const condition of rule.conditions ?? []) {
        if (!evaluateCondition(condition, ctx)) {
          reason = `condition_failed:${condition.type}`
          break
        }
      }
    }

    evaluated.push({
      rule,
      evaluation: {
        ruleId: rule.id,
        ruleName: rule.name,
        matched: reason === 'matched',
        reason,
      },
    })
  }

  const matched = evaluated
    .filter((item) => item.evaluation.matched)
    .map((item) => item.rule)
    .sort(compareRules)

  return { matched, reasons: evaluated.map((item) => item.evaluation) }
}
