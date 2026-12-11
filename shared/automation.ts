/**
 * 门禁联动（automation）的共享纯类型。
 *
 * 约束：
 * - 只放类型，不放运行时代码，也不 import 数据库/Nuxt/Node 运行时，
 *   前后端、执行引擎、管理端画布都可以直接引用同一份定义。
 * - 与数据库里 JSON 列的形状一一对应：trigger / conditions / actions / params。
 *   服务端落库前必须做运行时校验，类型只是编译期约束。
 * - 时间字段（createdAt / at / expiresAt 等）在 API / 共享类型里统一用
 *   ISO 8601 字符串（UTC，带 Z），与 JSON 序列化结果一致；
 *   数据库行内是 Date，由 server 层自行转换。
 *
 * 参见 docs/automation-linkage-design.md §4、§5、§6.7、§9。
 */

/** 设备大类，决定能不能被选为动作目标（§4.1） */
export type DeviceKind = 'terminal' | 'door' | 'lamp' | 'speaker' | 'display' | 'sensor' | 'gateway'

/** 下行通道，决定用哪个通道投递指令（§4.1） */
export type DeviceTransport = 'http' | 'ws' | 'mqtt' | 'local'

/**
 * 触发器类型（§5.1）。
 * P0 只实现 face.verified / face.rejected / access.verified，其余为后续扩展。
 */
export type AutomationTriggerType =
  | 'face.verified'
  | 'face.rejected'
  | 'access.verified'
  | 'door.opened'
  | 'door.closed'
  | 'door.held'
  | 'device.online'
  | 'device.offline'
  | 'schedule.tick'
  | 'manual'

/**
 * 触发器参数。不同 type 只读取其中一部分字段（见 §5.1）：
 * - face.verified：terminalDeviceId, decision, personId, level, irMode
 * - face.rejected：terminalDeviceId, reason, personId, level, irMode
 * - access.verified：method, direction, terminalDeviceId, personId
 * - door.opened / door.closed / door.held：durationMs（P2）
 * - device.online / device.offline：lastSeenAt（P2）
 * - schedule.tick：cron（P2）
 * - manual：actorId
 *
 * 未识别的字段允许存在（JSON 透传），执行引擎只读取自己认识的字段。
 */
export interface AutomationTriggerParams {
  /** 触发终端；face.* / access.verified 用它限定来源设备 */
  terminalDeviceId?: number
  /** face.verified 的命中结果 */
  decision?: 'match' | 'no_match'
  /** face.rejected 的拒绝原因 */
  reason?: 'no_match' | 'liveness_failed' | 'consent_expired'
  /** 关联人员；人脸场景由挑战/回执带出 */
  personId?: number
  /** 人脸安全等级，见 shared/face-protocol.ts（旧数据缺省按 L1） */
  level?: 'L1' | 'L2'
  /** IR 活体模式，见 shared/face-protocol.ts（旧数据缺省按 off） */
  irMode?: 'off' | 'optional' | 'required'
  /** access.verified 的验证方式 */
  method?: 'card' | 'pin' | 'face'
  /** 进入/离开；只对带方向的事件生效 */
  direction?: 'in' | 'out'
  /** door.opened / door.closed / door.held 的持续时长 */
  durationMs?: number
  /** device.online / device.offline 的最后在线时间（ISO 8601） */
  lastSeenAt?: string
  /** schedule.tick 的 cron 表达式，按站点时区求值 */
  cron?: string
  /** manual 的操作人 */
  actorId?: number
}

export interface AutomationTrigger {
  type: AutomationTriggerType
  /** 省略表示该触发器的全部事件都命中 */
  params?: AutomationTriggerParams
}

/** 条件类型（§5.2） */
export type AutomationConditionType = 'time.window' | 'person.match' | 'direction' | 'device.state'

/**
 * 条件参数。不同 type 只读取其中一部分字段（见 §5.2）：
 * - time.window：tz, days[], from, to（按站点时区求值，支持跨零点）
 * - person.match：personIds[], departments[], tags[]（不在名单内 = 不命中）
 * - direction：direction（只对带方向的事件生效）
 * - device.state：deviceId, state（P2）
 *
 * 条件求值用服务端 receivedAt，不用设备上报的 occurredAt。
 */
export interface AutomationConditionParams {
  /** time.window：时区，缺省用站点时区 */
  tz?: string
  /** time.window：0=周日 … 6=周六；缺省=每天 */
  days?: number[]
  /** time.window：本地时间 HH:mm；from > to 表示跨零点（22:00–06:00） */
  from?: string
  /** time.window：本地时间 HH:mm */
  to?: string
  /** person.match：允许的人员 id */
  personIds?: number[]
  /** person.match：允许的部门 */
  departments?: string[]
  /** person.match：允许的标签 */
  tags?: string[]
  /** direction：要求的事件方向 */
  direction?: 'in' | 'out'
  /** device.state：目标设备 */
  deviceId?: number
  /** device.state：期望状态 */
  state?: 'on' | 'off'
}

export interface AutomationCondition {
  type: AutomationConditionType
  params?: AutomationConditionParams
}

/** 动作类型（§5.3）；relay.pulse 为 §6.6 保留的本地自执行动作，P0 不下发 */
export type AutomationActionType =
  | 'door.unlock'
  | 'door.hold'
  | 'lamp.on'
  | 'lamp.off'
  | 'lamp.toggle'
  | 'lamp.set'
  | 'speaker.tts'
  | 'speaker.play'
  | 'display.show'
  | 'webhook.post'
  | 'delay'
  | 'relay.pulse'

/**
 * 动作参数。不同 type 只读取其中一部分字段（见 §5.3）：
 * - door.unlock：durationMs（300–10000，只能脉冲，必须等 ack）
 * - door.hold：durationMs（≤ 3600000，仅 superadmin 发布）
 * - lamp.set：on, brightness（0–100）
 * - speaker.tts：text（≤200 字）, volume, lang（默认不播姓名）
 * - speaker.play：soundId（白名单）
 * - display.show：templateId, text（模板白名单）
 * - webhook.post：url, headers, body（域名白名单，P2）
 * - delay：ms（≤ 60000）
 * - relay.pulse：channel, durationMs（§6.6，P0 不启用）
 */
export interface AutomationActionParams {
  /** door.unlock / door.hold / relay.pulse：脉冲时长 */
  durationMs?: number
  /** lamp.set：是否点亮 */
  on?: boolean
  /** lamp.set：亮度 0–100 */
  brightness?: number
  /** speaker.tts：播报文本（≤200 字） */
  text?: string
  /** speaker.tts：音量 0–100 */
  volume?: number
  /** speaker.tts：播报语言 */
  lang?: string
  /** speaker.play：音效 id（白名单） */
  soundId?: string
  /** display.show：模板 id（白名单） */
  templateId?: string
  /** webhook.post：目标地址（域名白名单） */
  url?: string
  /** webhook.post：请求头 */
  headers?: Record<string, string>
  /** webhook.post：请求体 */
  body?: unknown
  /** delay：链内延迟毫秒（≤60000） */
  ms?: number
  /** relay.pulse：继电器通道 */
  channel?: number
}

/**
 * 一条动作。delayMs / timeoutMs / retries 对所有动作通用。
 * 规则整体动作链长度上限 8（§5.3）。
 */
export interface AutomationAction {
  type: AutomationActionType
  /** 动作目标设备；delay / webhook.post 可以没有 */
  deviceId?: number
  params?: AutomationActionParams
  /** 链内延迟，默认 0 */
  delayMs?: number
  /** 单次投递超时，默认 2000 */
  timeoutMs?: number
  /** 重试次数，默认 1 */
  retries?: number
}

/**
 * 规则（API / 共享形状）。
 *
 * 数据库把 actions 拆到 automation_rule_actions（按 seq 排序），
 * 读出来时再组装回这里的 actions 数组；条件与触发器直接存 JSON。
 */
export interface AutomationRule {
  id: number
  siteId: number | null
  name: string
  enabled: boolean
  /** 同一次触发命中多条规则时按 priority DESC, id ASC 执行 */
  priority: number
  trigger: AutomationTrigger
  conditions: AutomationCondition[]
  actions: AutomationAction[]
  /** 冷却窗口，按 (ruleId) 计；冷却期内只记 skipped */
  cooldownMs: number
  /** 站点本地自然日的每日上限；null = 不限 */
  maxRunsPerDay: number | null
  /** 动作链中间失败后是否停止后续动作，默认 false（继续） */
  stopOnError: boolean
  /** 每次发布 version+1，run 里存 ruleSnapshot */
  version: number
  createdBy: number | null
  updatedBy: number | null
  /** ISO 8601 */
  createdAt: string
  /** ISO 8601 */
  updatedAt: string
}

/** 一次触发对应的 run 状态（§6.1、§9.3） */
export type AutomationRunStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'partial'
  | 'failed'
  | 'skipped'
  | 'expired'

/**
 * 开锁结果状态（§6.7.2）。严禁把 pending 显示成失败或成功。
 * - unlocked：收到门锁 ack 且成功
 * - pending：命令已发出，窗口内没等到 ack
 * - failed：门锁明确拒绝/执行失败
 * - unavailable：门锁不在线
 * - unknown：超过等待窗口仍未确认，且没有门磁/最终状态
 */
export type UnlockStatus = 'unlocked' | 'pending' | 'unknown' | 'failed' | 'unavailable'

/**
 * verify-result / identify-result 响应里的 `unlock` 字段（§6.7.1）。
 * 没有命中开锁规则时，响应不带该字段（老终端兼容）。
 */
export interface UnlockResult {
  actionId: string
  status: UnlockStatus
  doorDeviceId: number
  durationMs: number
  /** 结果产生时间，ISO 8601 */
  at: string
  /** 指令过期时间，ISO 8601；过期不补发 */
  expiresAt: string
  /** 建议终端多久后再查一次（长轮询/短轮询） */
  pollAfterMs?: number
  /** 失败/未知原因；成功为 null */
  reason?: string | null
}

/** GET /api/device/unlock-status 的响应（§6.7.4） */
export interface UnlockStatusResponse {
  actionId: string
  status: UnlockStatus
  /** 状态时间，ISO 8601 */
  at: string
  /** 失败/未知原因；成功为 null */
  reason?: string | null
}
