import { pgTable, serial, text, timestamp, boolean, uniqueIndex, index, jsonb, integer } from 'drizzle-orm/pg-core'

export const events = pgTable('events', {
  id: serial('id').primaryKey(),
  title: text('title').notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
})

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
