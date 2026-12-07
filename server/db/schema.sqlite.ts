import { sqliteTable, integer, text, uniqueIndex, index } from 'drizzle-orm/sqlite-core'

export const events = sqliteTable('events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
})

export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash'),
  provider: text('provider').notNull().default('local'),
  externalId: text('external_id'),
  name: text('name'),
  email: text('email'),
  avatar: text('avatar'),
  role: text('role').notNull().default('user'),
  locale: text('locale'),
  timezone: text('timezone'),
  phone: text('phone'),
  phoneVerified: integer('phone_verified', { mode: 'boolean' }).notNull().default(false),
}, (table) => [
  uniqueIndex('users_provider_external_id_unique').on(table.provider, table.externalId),
])

export const devices = sqliteTable('devices', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  // 对外的设备标识（出厂序列号或 dev_xxx），不用于鉴权
  publicId: text('public_id').notNull().unique(),
  name: text('name').notNull(),
  model: text('model'),
  location: text('location'),
  status: text('status').notNull().default('active'), // active | disabled
  heartbeatIntervalSec: integer('heartbeat_interval_sec').notNull().default(60),
  lastSeenAt: integer('last_seen_at', { mode: 'timestamp' }),
  lastIp: text('last_ip'),
  firmware: text('firmware'),
  meta: text('meta', { mode: 'json' }).$type<Record<string, unknown>>(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index('devices_status_idx').on(table.status),
])

export const deviceTokens = sqliteTable('device_tokens', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  deviceId: integer('device_id').notNull().references(() => devices.id, { onDelete: 'cascade' }),
  // 只存 sha256，明文只在签发时返回一次
  tokenHash: text('token_hash').notNull().unique(),
  tokenPrefix: text('token_prefix').notNull(),
  label: text('label'),
  expiresAt: integer('expires_at', { mode: 'timestamp' }),
  lastUsedAt: integer('last_used_at', { mode: 'timestamp' }),
  revokedAt: integer('revoked_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index('device_tokens_device_idx').on(table.deviceId),
])
