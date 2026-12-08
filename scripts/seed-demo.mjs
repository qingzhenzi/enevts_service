#!/usr/bin/env node
/**
 * 写入一台演示设备 + 人员 + 最近 3 天的在线会话、打卡和操作记录。
 *
 * 用法：
 *   pnpm demo:seed
 *
 * 只操作 SQLite；会先删除旧的演示数据，不影响其他设备/人员。
 * 运行后会生成 data/demo-device.env，里面是模拟器需要的凭据。
 */
import Database from 'better-sqlite3'
import { createCipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

try {
  process.loadEnvFile('.env')
} catch {}

const dialect = process.env.DB_DIALECT || 'sqlite'
if (dialect !== 'sqlite') {
  console.error('demo:seed 目前只支持 SQLite（DB_DIALECT=sqlite）')
  process.exit(1)
}

const appSecret = process.env.NUXT_APP_SECRET
if (!appSecret) {
  console.error('缺少 NUXT_APP_SECRET，无法生成签名密钥密文')
  process.exit(1)
}

const dbPath = resolve(process.env.DATABASE_URL || './data/dev.db')
mkdirSync(dirname(dbPath), { recursive: true })

const db = new Database(dbPath)
db.pragma('foreign_keys = ON')

const requiredTables = ['devices', 'device_tokens', 'device_sessions', 'device_activities', 'persons', 'checkin_events', 'users']
const existingTables = new Set(
  db.prepare("select name from sqlite_master where type = 'table'").all().map(row => row.name),
)
for (const table of requiredTables) {
  if (!existingTables.has(table)) {
    console.error(`缺少表 ${table}，请先启动一次服务让迁移执行`)
    process.exit(1)
  }
}

const DEVICE_PUBLIC_ID = 'dev_demo_checkin'
const PERSON_UID = 'DEMO-001'
const PERSON_CODE = 'per_demo000001'
const TOKEN_LABEL = '演示令牌'
const HEARTBEAT_SEC = 60

function encryptSecret(secret) {
  const key = Buffer.from(hkdfSync(
    'sha256',
    Buffer.from(appSecret, 'utf8'),
    Buffer.from('enevts', 'utf8'),
    Buffer.from('enevts/device-hmac/v1', 'utf8'),
    32,
  ))
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url')
}

function shanghai(dayOffset, hour, minute) {
  const now = new Date()
  const shanghaiNow = new Date(now.getTime() + 8 * 3_600_000)
  const base = Date.UTC(
    shanghaiNow.getUTCFullYear(),
    shanghaiNow.getUTCMonth(),
    shanghaiNow.getUTCDate() + dayOffset,
    hour,
    minute,
  )
  return new Date(base - 8 * 3_600_000)
}

const sec = date => Math.floor(date.getTime() / 1000)
const iso = date => date.toISOString()

const token = `evt_${randomBytes(32).toString('base64url')}`
const secret = `evt_hmac_${randomBytes(32).toString('base64url')}`
const tokenHash = createHash('sha256').update(token).digest('hex')
const oldTokenHash = createHash('sha256').update(`old-${randomBytes(16).toString('hex')}`).digest('hex')

const now = new Date()
const createdAt = shanghai(-3, 8, 30)

// 只清理演示数据
const existingDevice = db.prepare('select id from devices where public_id = ?').get(DEVICE_PUBLIC_ID)
if (existingDevice) {
  db.prepare('delete from checkin_events where device_id = ?').run(existingDevice.id)
  db.prepare('delete from devices where id = ?').run(existingDevice.id)
}
db.prepare('delete from checkin_events where person_id in (select id from persons where uid = ?)').run(PERSON_UID)
db.prepare('delete from persons where uid = ?').run(PERSON_UID)

const tx = db.transaction(() => {
  db.prepare(`
    insert into persons (code, uid, name, department, status, meta, created_at, updated_at)
    values (?, ?, ?, ?, 'active', ?, ?, ?)
  `).run(
    PERSON_CODE,
    PERSON_UID,
    '演示员工',
    '演示部门',
    JSON.stringify({ demo: true }),
    sec(createdAt),
    sec(createdAt),
  )

  const personId = db.prepare('select id from persons where uid = ?').get(PERSON_UID).id

  db.prepare(`
    insert into devices
      (public_id, name, model, location, status, hmac_secret_enc, heartbeat_interval_sec,
       last_seen_at, last_ip, firmware, meta, created_at, updated_at)
    values (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    DEVICE_PUBLIC_ID,
    '演示打卡机',
    'DemoFace-1',
    '1F 大厅',
    encryptSecret(secret),
    HEARTBEAT_SEC,
    sec(now),
    '127.0.0.1',
    '1.0.0-demo',
    JSON.stringify({ demo: true }),
    sec(createdAt),
    sec(now),
  )

  const deviceId = db.prepare('select id from devices where public_id = ?').get(DEVICE_PUBLIC_ID).id

  db.prepare(`
    insert into device_tokens (device_id, token_hash, token_prefix, label, last_used_at, created_at)
    values (?, ?, ?, ?, ?, ?)
  `).run(deviceId, tokenHash, token.slice(0, 12), TOKEN_LABEL, sec(now), sec(createdAt))

  db.prepare(`
    insert into device_tokens (device_id, token_hash, token_prefix, label, revoked_at, created_at)
    values (?, ?, ?, ?, ?, ?)
  `).run(deviceId, oldTokenHash, 'evt_demo_old', '旧令牌（已吊销）', sec(shanghai(-2, 9, 0)), sec(createdAt))

  const insertSession = db.prepare(`
    insert into device_sessions (device_id, started_at, last_seen_at, ended_at, close_reason, source_ip)
    values (?, ?, ?, ?, 'timeout', '127.0.0.1')
  `)
  const insertEvent = db.prepare(`
    insert into checkin_events
      (device_id, person_id, occurred_at, received_at, client_event_id, direction, meta, source_ip)
    values (?, ?, ?, ?, ?, ?, ?, '127.0.0.1')
  `)
  const insertActivity = db.prepare(`
    insert into device_activities (device_id, type, actor_id, created_at, meta)
    values (?, ?, ?, ?, ?)
  `)

  const actor = db.prepare('select id from users order by id limit 1').get()

  insertActivity.run(deviceId, 'created', actor?.id ?? null, sec(createdAt), JSON.stringify({ demo: true }))
  insertActivity.run(
    deviceId,
    'credentials_rotated',
    actor?.id ?? null,
    sec(shanghai(-2, 9, 0)),
    JSON.stringify({ demo: true }),
  )

  const ranges = [
    [8, 55, 12, 0],
    [13, 25, 18, 10],
  ]

  let lastSeen = createdAt
  let sequence = 0

  for (const day of [-2, -1, 0]) {
    for (const [startHour, startMinute, endHour, endMinute] of ranges) {
      const start = shanghai(day, startHour, startMinute)
      if (start > now) continue

      const plannedEnd = shanghai(day, endHour, endMinute)
      const end = plannedEnd < now ? plannedEnd : now
      const sessionLastSeen = new Date(end.getTime() - 60_000)
      const sessionEnded = new Date(Math.min(sessionLastSeen.getTime() + HEARTBEAT_SEC * 2.5 * 1000, now.getTime()))

      insertSession.run(deviceId, sec(start), sec(sessionLastSeen), sec(sessionEnded))
      lastSeen = sessionEnded

      const checkins = [
        [9, 5],
        [18, 5],
      ]
      for (const [hour, minute] of checkins) {
        const occurredAt = shanghai(day, hour, minute)
        if (occurredAt < start || occurredAt > end) continue

        sequence += 1
        insertEvent.run(
          deviceId,
          personId,
          sec(occurredAt),
          sec(new Date(occurredAt.getTime() + 2_000)),
          `demo-${iso(occurredAt).slice(0, 10)}-${sequence}`,
          hour < 12 ? 'in' : 'out',
          JSON.stringify({ method: sequence % 2 === 0 ? 'face' : 'card', demo: true }),
        )
      }
    }
  }

  db.prepare('update devices set last_seen_at = ? where id = ?').run(sec(lastSeen), deviceId)
})

tx()

const envFile = [
  `BASE_URL=http://localhost:3001`,
  `DEVICE_TOKEN=${token}`,
  `DEVICE_HMAC_SECRET=${secret}`,
  `PERSON_UID=${PERSON_UID}`,
  `HEARTBEAT_SEC=${HEARTBEAT_SEC}`,
  `CHECKIN_ONCE=1`,
  '',
].join('\n')

writeFileSync('data/demo-device.env', envFile)

const counts = {
  sessions: db.prepare('select count(*) c from device_sessions where device_id = (select id from devices where public_id = ?)').get(DEVICE_PUBLIC_ID).c,
  events: db.prepare('select count(*) c from checkin_events where device_id = (select id from devices where public_id = ?)').get(DEVICE_PUBLIC_ID).c,
  activities: db.prepare('select count(*) c from device_activities where device_id = (select id from devices where public_id = ?)').get(DEVICE_PUBLIC_ID).c,
}

db.close()

console.log('演示数据已写入：')
console.log(`  设备：${DEVICE_PUBLIC_ID}（演示打卡机）`)
console.log(`  人员：${PERSON_UID}（演示员工）`)
console.log(`  会话：${counts.sessions} 段，打卡：${counts.events} 条，操作：${counts.activities} 条`)
console.log('')
console.log('刷新后台 /admin/devices，展开「演示打卡机」就能看到在线历史和最近打卡。')
console.log('')
console.log('让这台假设备持续上线：')
console.log('  set -a; . data/demo-device.env; set +a; pnpm device:sim')
