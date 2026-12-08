import { pgTable, serial, text, timestamp, boolean, uniqueIndex, index, jsonb, integer } from 'drizzle-orm/pg-core'

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash'),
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

export const devices = pgTable('devices', {
  id: serial('id').primaryKey(),
  // 对外的设备标识（出厂序列号或 dev_xxx），不用于鉴权
  publicId: text('public_id').notNull().unique(),
  name: text('name').notNull(),
  model: text('model'),
  location: text('location'),
  status: text('status').notNull().default('active'), // active | disabled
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
