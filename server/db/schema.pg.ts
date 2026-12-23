import { pgTable, serial, text, timestamp, boolean, uniqueIndex, index, jsonb, integer, bigint, doublePrecision, type AnyPgColumn } from 'drizzle-orm/pg-core'
import type {
  AutomationCondition,
  AutomationTrigger,
  DeviceKind,
  DeviceTransport,
} from '../../shared/automation'
import type { LayoutDoc } from '../../shared/layout'

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash'),
  // TOTP 二次认证：密钥用 NUXT_APP_SECRET 派生密钥加密后落库；恢复码只存 sha256。
  totpSecretEnc: text('totp_secret_enc'),
  totpEnabled: boolean('totp_enabled').notNull().default(false),
  totpLastStep: integer('totp_last_step'),
  recoveryCodes: text('recovery_codes'),
  passwordChangedAt: timestamp('password_changed_at', { withTimezone: true }),
  // 连续失败计数 + 锁定时间：重启后仍然生效，慢速分布式试密也会被累计。
  failedLoginCount: integer('failed_login_count').notNull().default(0),
  lockedUntil: timestamp('locked_until', { withTimezone: true }),
  totpFailedCount: integer('totp_failed_count').notNull().default(0),
  totpLockedUntil: timestamp('totp_locked_until', { withTimezone: true }),
  provider: text('provider').notNull().default('local'),
  externalId: text('external_id'),
  name: text('name'),
  email: text('email'),
  avatar: text('avatar'),
  role: text('role').notNull().default('user'),
  status: text('status').notNull().default('active'), // active | disabled
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  locale: text('locale'),
  timezone: text('timezone'),
  phone: text('phone'),
  phoneVerified: boolean('phone_verified').notNull().default(false),
}, (table) => [
  uniqueIndex('users_provider_external_id_unique').on(table.provider, table.externalId),
])

// 站点：当前单站点，但规则作用域/时区/MQTT 主题都以站点为边界（设计 §4、§9.1）
export const sites = pgTable('sites', {
  id: serial('id').primaryKey(),
  // 站点稳定标识，用于 MQTT 主题等外部引用
  key: text('key').notNull().unique(),
  name: text('name').notNull(),
  timezone: text('timezone').notNull().default('Asia/Shanghai'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const devices = pgTable('devices', {
  id: serial('id').primaryKey(),
  // 对外的设备标识（出厂序列号或 dev_xxx），不用于鉴权
  publicId: text('public_id').notNull().unique(),
  name: text('name').notNull(),
  model: text('model'),
  location: text('location'),
  status: text('status').notNull().default('active'), // active | disabled
  // 设备分类与下行通道；老设备默认 terminal/http，行为不变（设计 §4.1）
  siteId: integer('site_id').references(() => sites.id, { onDelete: 'set null' }),
  kind: text('kind').$type<DeviceKind>().notNull().default('terminal'),
  transport: text('transport').$type<DeviceTransport>().notNull().default('http'),
  // 网关归属，自引用；网关删除/脱离时子设备保留
  parentId: integer('parent_id').references((): AnyPgColumn => devices.id, { onDelete: 'set null' }),
  // 能力白名单；NULL 视为 []，保存规则时拒绝（设计 §9.5）
  capabilities: jsonb('capabilities').$type<string[]>(),
  // HMAC 是强制要求：所有设备都必须带签名，密钥用 NUXT_APP_SECRET 派生的密钥加密存储
  hmacSecretEnc: text('hmac_secret_enc'),
  heartbeatIntervalSec: integer('heartbeat_interval_sec').notNull().default(60),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  lastIp: text('last_ip'),
  firmware: text('firmware'),
  meta: jsonb('meta').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('devices_status_idx').on(table.status),
])

export const deviceTokens = pgTable('device_tokens', {
  id: serial('id').primaryKey(),
  deviceId: integer('device_id').notNull().references(() => devices.id, { onDelete: 'cascade' }),
  // 只存 sha256，明文只在签发时返回一次
  tokenHash: text('token_hash').notNull().unique(),
  tokenPrefix: text('token_prefix').notNull(),
  label: text('label'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('device_tokens_device_idx').on(table.deviceId),
])

export const persons = pgTable('persons', {
  id: serial('id').primaryKey(),
  // 系统内部编号，创建时自动生成；uid 是设备上报用的外部标识
  code: text('code').unique(),
  // 设备/考勤系统里的用户标识，设备上报时用它定位人，不暴露数据库 id
  uid: text('uid').notNull().unique(),
  name: text('name').notNull(),
  department: text('department'),
  status: text('status').notNull().default('active'), // active | disabled
  meta: jsonb('meta').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('persons_department_idx').on(table.department),
])

export const checkinEvents = pgTable('checkin_events', {
  id: serial('id').primaryKey(),
  deviceId: integer('device_id').notNull().references(() => devices.id),
  personId: integer('person_id').notNull().references(() => persons.id),
  // 设备上报的事件时间（UTC），可能受设备时钟影响
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  // 服务端收到的时间，排序与排查时以它为准
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  // 设备侧幂等键；为空时不做去重
  clientEventId: text('client_event_id'),
  // 进入/离开；设备可以上报 direction 或 meta.direction
  direction: text('direction'), // in | out
  meta: jsonb('meta').$type<Record<string, unknown>>(),
  sourceIp: text('source_ip'),
}, (table) => [
  uniqueIndex('checkin_events_device_client_unique').on(table.deviceId, table.clientEventId),
  index('checkin_events_person_occurred_idx').on(table.personId, table.occurredAt),
  index('checkin_events_device_occurred_idx').on(table.deviceId, table.occurredAt),
  index('checkin_events_occurred_idx').on(table.occurredAt),
  index('checkin_events_direction_occurred_idx').on(table.direction, table.occurredAt),
])

// 管理员手动标记的考勤原因：仅当对应日期/时段没有机器签到记录时可设置（请假等）
// slotKey 为空字符串表示全天；slotLabel 为创建时的时段名快照
export const personMarks = pgTable('person_marks', {
  id: serial('id').primaryKey(),
  personId: integer('person_id').notNull().references(() => persons.id, { onDelete: 'cascade' }),
  dateKey: text('date_key').notNull(),
  slotKey: text('slot_key').notNull().default(''),
  slotLabel: text('slot_label'),
  reason: text('reason').notNull(),
  note: text('note'),
  createdById: integer('created_by_id'),
  createdByName: text('created_by_name'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('person_marks_person_date_slot_unique').on(table.personId, table.dateKey, table.slotKey),
  index('person_marks_person_date_idx').on(table.personId, table.dateKey),
])

// 软件层可配置项：key 固定，value 为 JSON
export const appSettings = pgTable('app_settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').$type<unknown>(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: integer('updated_by'),
})

// 在线会话：一次上线到超时/停用为一段
export const deviceSessions = pgTable('device_sessions', {
  id: serial('id').primaryKey(),
  deviceId: integer('device_id').notNull().references(() => devices.id, { onDelete: 'cascade' }),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  closeReason: text('close_reason'), // timeout | disabled | credentials_rotated
  sourceIp: text('source_ip'),
}, (table) => [
  index('device_sessions_device_started_idx').on(table.deviceId, table.startedAt),
])

// 设备操作记录：创建、启停、凭据重置、令牌吊销
export const deviceActivities = pgTable('device_activities', {
  id: serial('id').primaryKey(),
  deviceId: integer('device_id').notNull().references(() => devices.id, { onDelete: 'cascade' }),
  type: text('type').notNull(),
  actorId: integer('actor_id').references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  meta: jsonb('meta').$type<Record<string, unknown>>(),
}, (table) => [
  index('device_activities_device_idx').on(table.deviceId, table.createdAt),
])

// ---------------------------------------------------------------------------
// 人脸：控制面只保存 subject_id 映射、同意与审计，不保存图像/向量。
// 模板只存在于独立 face-service 的加密库里。
// ---------------------------------------------------------------------------

export const faceSubjects = pgTable('face_subjects', {
  id: serial('id').primaryKey(),
  personId: integer('person_id').notNull().unique().references(() => persons.id, { onDelete: 'cascade' }),
  subjectId: text('subject_id').notNull().unique(),
  /** 1:N 分组；默认 default */
  groupId: text('group_id').notNull().default('default'),
  status: text('status').notNull().default('pending'),
  consentVersion: text('consent_version').notNull(),
  consentAt: timestamp('consent_at', { withTimezone: true }).notNull().defaultNow(),
  consentBy: integer('consent_by').references(() => users.id),
  consentNote: text('consent_note'),
  retentionUntil: timestamp('retention_until', { withTimezone: true }).notNull(),
  enrolledAt: timestamp('enrolled_at', { withTimezone: true }),
  lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true }),
  templateVersion: integer('template_version'),
  model: text('model'),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('face_subjects_status_idx').on(table.status),
])

export const faceChallenges = pgTable('face_challenges', {
  id: serial('id').primaryKey(),
  challengeId: text('challenge_id').notNull().unique(),
  // identify 时还没有具体人员，personId/subjectId 可以为空
  personId: integer('person_id').references(() => persons.id, { onDelete: 'cascade' }),
  subjectId: text('subject_id'),
  deviceId: integer('device_id').notNull().references(() => devices.id, { onDelete: 'cascade' }),
  purpose: text('purpose').notNull(),
  /** identify 时记录检索分组 */
  groupId: text('group_id'),
  nonce: text('nonce').notNull(),
  ticketJti: text('ticket_jti').notNull().unique(),
  status: text('status').notNull().default('pending'),
  decision: text('decision'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  sourceIp: text('source_ip'),
}, (table) => [
  index('face_challenges_status_expires_idx').on(table.status, table.expiresAt),
  index('face_challenges_person_idx').on(table.personId, table.createdAt),
])

export const faceEnrollCodes = pgTable('face_enroll_codes', {
  id: serial('id').primaryKey(),
  personId: integer('person_id').notNull().references(() => persons.id, { onDelete: 'cascade' }),
  codeHash: text('code_hash').notNull().unique(),
  codePrefix: text('code_prefix').notNull(),
  createdBy: integer('created_by').references(() => users.id),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  usedByDeviceId: integer('used_by_device_id').references(() => devices.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('face_enroll_codes_person_idx').on(table.personId, table.createdAt),
])

export const faceAuditEvents = pgTable('face_audit_events', {
  id: serial('id').primaryKey(),
  personId: integer('person_id').references(() => persons.id, { onDelete: 'set null' }),
  subjectId: text('subject_id'),
  deviceId: integer('device_id').references(() => devices.id, { onDelete: 'set null' }),
  actorId: integer('actor_id').references(() => users.id, { onDelete: 'set null' }),
  action: text('action').notNull(),
  outcome: text('outcome').notNull(),
  meta: jsonb('meta').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('face_audit_person_idx').on(table.personId, table.createdAt),
  index('face_audit_created_idx').on(table.createdAt),
])

// ---------------------------------------------------------------------------
// 门禁联动：触发 + 条件 + 动作（设计 §5、§9.2–§9.3）
// 画布 layouts / layout_versions 见文件末尾（设计 §9.4）。
// ---------------------------------------------------------------------------

export const automationRules = pgTable('automation_rules', {
  id: serial('id').primaryKey(),
  siteId: integer('site_id').references(() => sites.id, { onDelete: 'set null' }),
  name: text('name').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  // 同一次触发命中多条规则时按 priority DESC, id ASC 执行
  priority: integer('priority').notNull().default(100),
  trigger: jsonb('trigger').$type<AutomationTrigger>().notNull(),
  conditions: jsonb('conditions').$type<AutomationCondition[]>().notNull().default([]),
  // 冷却窗口，按 (ruleId) 计；冷却期内只记 skipped
  cooldownMs: integer('cooldown_ms').notNull().default(0),
  // 站点本地自然日上限；NULL = 不限
  maxRunsPerDay: integer('max_runs_per_day'),
  stopOnError: boolean('stop_on_error').notNull().default(false),
  // 每次发布 version+1，run 里存 ruleSnapshot
  version: integer('version').notNull().default(1),
  createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  updatedBy: integer('updated_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('automation_rules_site_idx').on(table.siteId, table.enabled),
])

// 规则的动作链；读取时按 seq 组装回规则 JSON 的 actions 数组
export const automationRuleActions = pgTable('automation_rule_actions', {
  id: serial('id').primaryKey(),
  ruleId: integer('rule_id').notNull().references(() => automationRules.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  deviceId: integer('device_id').references(() => devices.id, { onDelete: 'set null' }),
  type: text('type').notNull(), // door.unlock / lamp.set / speaker.tts ...
  params: jsonb('params').$type<Record<string, unknown>>(),
  delayMs: integer('delay_ms').notNull().default(0),
  timeoutMs: integer('timeout_ms').notNull().default(2000),
  retries: integer('retries').notNull().default(1),
}, (table) => [
  index('automation_rule_actions_rule_idx').on(table.ruleId, table.seq),
  index('automation_rule_actions_device_idx').on(table.deviceId),
])

// 一次触发一条 run；改规则后仍靠 ruleSnapshot 解释历史行为
export const automationRuns = pgTable('automation_runs', {
  id: serial('id').primaryKey(),
  ruleId: integer('rule_id').references(() => automationRules.id, { onDelete: 'set null' }),
  ruleVersion: integer('rule_version'),
  ruleSnapshot: jsonb('rule_snapshot').$type<unknown>(),
  // 幂等键：rule:{ruleId}:event:{challengeId|checkinEventId} / rule:{ruleId}:slot:... / manual:{ulid}
  dedupeKey: text('dedupe_key').notNull().unique(),
  triggerType: text('trigger_type').notNull(),
  triggerRef: text('trigger_ref'), // challengeId / checkinEventId / slot
  sourceDeviceId: integer('source_device_id').references(() => devices.id, { onDelete: 'set null' }),
  personId: integer('person_id').references(() => persons.id, { onDelete: 'set null' }),
  status: text('status').notNull().default('queued'), // queued|running|succeeded|partial|failed|skipped|expired
  reason: text('reason'),
  traceId: text('trace_id'),
  payload: jsonb('payload').$type<Record<string, unknown>>(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  latencyMs: integer('latency_ms'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('automation_runs_created_idx').on(table.createdAt),
  index('automation_runs_rule_idx').on(table.ruleId, table.createdAt),
  index('automation_runs_device_idx').on(table.sourceDeviceId, table.createdAt),
])

// 每个动作一条；actionId 全局唯一，是设备侧去重的依据
export const automationRunActions = pgTable('automation_run_actions', {
  id: serial('id').primaryKey(),
  runId: integer('run_id').notNull().references(() => automationRuns.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  deviceId: integer('device_id').references(() => devices.id, { onDelete: 'set null' }),
  actionId: text('action_id').notNull().unique(),
  type: text('type').notNull(),
  params: jsonb('params').$type<Record<string, unknown>>(),
  status: text('status').notNull().default('pending'), // pending|sent|acked|failed|expired|skipped|timed_out
  attempts: integer('attempts').notNull().default(0),
  error: text('error'),
  dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
  ackedAt: timestamp('acked_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
}, (table) => [
  index('automation_run_actions_run_idx').on(table.runId, table.seq),
])

// 通道层账本：一次业务动作可能对应多次投递/合并
export const deviceCommands = pgTable('device_commands', {
  id: serial('id').primaryKey(),
  actionId: text('action_id').notNull().unique(),
  deviceId: integer('device_id').notNull().references(() => devices.id, { onDelete: 'cascade' }),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  status: text('status').notNull().default('queued'), // queued|sent|acked|failed|expired|superseded|timed_out
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  ackedAt: timestamp('acked_at', { withTimezone: true }),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('device_commands_device_status_idx').on(table.deviceId, table.status),
  index('device_commands_expires_idx').on(table.expiresAt),
])

// ---------------------------------------------------------------------------
// 可视化编排画布：节点位置/视口只存 doc（纯展示态），连线由规则推导；
// layout_versions 保存发布快照用于回滚（设计 §8.4、§9.4）。
// ---------------------------------------------------------------------------

export const layouts = pgTable('layouts', {
  id: serial('id').primaryKey(),
  // 站点删除后画布保留为未归属，便于人工处理（设计 §9.4，任务要求 set null）
  siteId: integer('site_id').references(() => sites.id, { onDelete: 'set null' }),
  name: text('name').notNull(),
  width: integer('width').notNull().default(1920),
  height: integer('height').notNull().default(1080),
  backgroundUrl: text('background_url'),
  // 节点位置/视口/网格/背景，形状见 shared/layout.ts 的 LayoutDoc
  doc: jsonb('doc').$type<LayoutDoc>().notNull(),
  // 乐观锁版本号：每次发布 version+1，PUT 用 If-Match 校验（设计 §10.1）
  version: integer('version').notNull().default(1),
  status: text('status').notNull().default('draft'), // draft|published
  publishedAt: timestamp('published_at', { withTimezone: true }),
  updatedBy: integer('updated_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('layouts_site_name_unique').on(table.siteId, table.name),
  index('layouts_updated_at_idx').on(table.updatedAt),
])

// 发布快照：只追加不改写，回滚到任一历史版本
export const layoutVersions = pgTable('layout_versions', {
  id: serial('id').primaryKey(),
  layoutId: integer('layout_id').notNull().references(() => layouts.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  doc: jsonb('doc').$type<LayoutDoc>().notNull(),
  publishedBy: integer('published_by').references(() => users.id, { onDelete: 'set null' }),
  publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('layout_versions_unique').on(table.layoutId, table.version),
])

// 管理操作审计：谁在什么时候对哪个对象做了什么，以及成功/失败。
// actorName / actorEmail 留快照，用户被删除或改邮箱后记录仍可读。
export const auditEvents = pgTable('audit_events', {
  id: serial('id').primaryKey(),
  actorId: integer('actor_id').references(() => users.id, { onDelete: 'set null' }),
  actorName: text('actor_name'),
  actorEmail: text('actor_email'),
  action: text('action').notNull(),
  targetType: text('target_type'),
  targetId: text('target_id'),
  outcome: text('outcome').notNull().default('success'), // success | failure
  ip: text('ip'),
  requestId: text('request_id'),
  meta: jsonb('meta').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('audit_events_created_idx').on(table.createdAt),
  index('audit_events_actor_idx').on(table.actorId, table.createdAt),
  index('audit_events_action_idx').on(table.action, table.createdAt),
])

// 流量聚合：概览「运行分析」的访问量来源（与 sqlite 版同构）。超过 90 天由采样插件定期清理。
export const trafficBuckets = pgTable('traffic_buckets', {
  id: serial('id').primaryKey(),
  bucketStart: timestamp('bucket_start', { withTimezone: true }).notNull(),
  path: text('path').notNull(),
  kind: text('kind').notNull(), // page | api
  statusClass: text('status_class').notNull(), // 2xx | 3xx | 4xx | 5xx
  count: integer('count').notNull().default(0),
  bytesOut: bigint('bytes_out', { mode: 'number' }).notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('traffic_buckets_unique').on(table.bucketStart, table.path, table.kind, table.statusClass),
  index('traffic_buckets_start_idx').on(table.bucketStart),
])

// 逐条请求记录：路径分析页（/admin/traffic）明细与按路径/用户/IP 汇总的来源（与 sqlite 版同构）。
export const requestLogs = pgTable('request_logs', {
  id: serial('id').primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  method: text('method').notNull(),
  path: text('path').notNull(),
  kind: text('kind').notNull(), // page | api
  status: integer('status').notNull(),
  durationMs: doublePrecision('duration_ms').notNull().default(0),
  bytesOut: bigint('bytes_out', { mode: 'number' }).notNull().default(0),
  ip: text('ip'),
  userId: integer('user_id'),
  userName: text('user_name'),
  userEmail: text('user_email'),
}, (table) => [
  index('request_logs_created_idx').on(table.createdAt),
  index('request_logs_path_created_idx').on(table.path, table.createdAt),
  index('request_logs_ip_created_idx').on(table.ip, table.createdAt),
  index('request_logs_user_created_idx').on(table.userId, table.createdAt),
])

// 系统资源采样：控制面 + 人脸服务 + 人脸引擎进程的 CPU/内存占用及总和（与 sqlite 版同构）。
export const resourceSamples = pgTable('resource_samples', {
  id: serial('id').primaryKey(),
  sampledAt: timestamp('sampled_at', { withTimezone: true }).notNull().defaultNow(),
  controlCpuPct: doublePrecision('control_cpu_pct').notNull().default(0),
  controlMemBytes: bigint('control_mem_bytes', { mode: 'number' }).notNull().default(0),
  faceCpuPct: doublePrecision('face_cpu_pct'),
  faceMemBytes: bigint('face_mem_bytes', { mode: 'number' }),
  engineCpuPct: doublePrecision('engine_cpu_pct'),
  engineMemBytes: bigint('engine_mem_bytes', { mode: 'number' }),
  totalCpuPct: doublePrecision('total_cpu_pct').notNull().default(0),
  totalMemBytes: bigint('total_mem_bytes', { mode: 'number' }).notNull().default(0),
  // 窗口内每秒采样峰值：control/face/engine 各自 CPU 与内存峰值，总峰值为同时刻求和的最大值
  controlCpuMaxPct: doublePrecision('control_cpu_max_pct').notNull().default(0),
  controlMemMaxBytes: bigint('control_mem_max_bytes', { mode: 'number' }).notNull().default(0),
  faceCpuMaxPct: doublePrecision('face_cpu_max_pct'),
  faceMemMaxBytes: bigint('face_mem_max_bytes', { mode: 'number' }),
  engineCpuMaxPct: doublePrecision('engine_cpu_max_pct'),
  engineMemMaxBytes: bigint('engine_mem_max_bytes', { mode: 'number' }),
  totalCpuMaxPct: doublePrecision('total_cpu_max_pct').notNull().default(0),
  diskPct: doublePrecision('disk_pct'),
}, (table) => [
  index('resource_samples_at_idx').on(table.sampledAt),
])
