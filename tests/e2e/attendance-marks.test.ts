import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setup, fetch as nuxtFetch } from '@nuxt/test-utils/e2e'
import Database from 'better-sqlite3'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { encryptDeviceSecret } from '../../server/utils/crypto'
import { hashLocalPassword } from '../../server/utils/password'

const appSecret = 'e2e-marks-app-secret-01234567890'
const dbPath = resolve('data/e2e-marks.db')
const port = 3198

process.env.NUXT_APP_SECRET = appSecret

for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true })
mkdirSync('data', { recursive: true })

await setup({
  server: true,
  port,
  env: {
    NUXT_APP_SECRET: appSecret,
    DATABASE_URL: dbPath,
    DB_DIALECT: 'sqlite',
    LOG_TO_FILE: 'false',
    NUXT_TELEMETRY_DISABLED: '1',
    DEVICE_RATE_LIMIT_PER_MIN: '1000',
    DEVICE_AUTH_FAILURE_LIMIT_PER_MIN: '1000',
  },
})

const adminPassword = 'E2E-marks-Pass-1234'
const token = `evt_${randomBytes(32).toString('base64url')}`
const secret = `evt_hmac_${randomBytes(32).toString('base64url')}`
const tokenHash = createHash('sha256').update(token).digest('hex')

let db: Database.Database
let personId: number
let sessionCookie = ''

function shanghaiTodayKey() {
  return new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
}

const today = shanghaiTodayKey()

function sign(path: string, body = '', method = 'POST') {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const nonce = randomBytes(12).toString('hex')
  const bodyHash = createHash('sha256').update(body).digest('hex')
  const payload = `${method}\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`
  const signature = createHmac('sha256', secret).update(payload).digest('hex')
  return { timestamp, nonce, signature }
}

function deviceHeaders(path: string, body = '') {
  const { timestamp, nonce, signature } = sign(path, body)
  return {
    authorization: `Bearer ${token}`,
    'x-timestamp': timestamp,
    'x-nonce': nonce,
    'x-signature': signature,
  }
}

async function request(path: string, options: { method?: string, body?: any, device?: boolean } = {}) {
  const hasBody = options.body !== undefined
  const bodyText = hasBody ? JSON.stringify(options.body) : ''
  const headers: Record<string, string> = {}
  if (sessionCookie && !options.device) headers.cookie = sessionCookie
  if (options.device) Object.assign(headers, deviceHeaders(path, bodyText))
  if (hasBody) headers['content-type'] = 'application/json'

  const response = await nuxtFetch(path, {
    method: options.method ?? (hasBody ? 'POST' : 'GET'),
    body: hasBody ? bodyText : undefined,
    headers,
  })
  const text = await response.text()
  let data: any = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  return { status: response.status, data }
}

async function getSheetRow() {
  const { status, data } = await request(`/api/admin/events/attendance-sheet?date=${today}`)
  expect(status).toBe(200)
  return data
}

beforeAll(async () => {
  db = new Database(dbPath)
  db.pragma('foreign_keys = ON')
  const now = Math.floor(Date.now() / 1000)

  const person = db.prepare(`
    insert into persons (code, uid, name, department, status, created_at, updated_at)
    values (?, ?, ?, ?, 'active', ?, ?)
  `).run('per_e2e_mark_1', 'E2E-MARK-1', '标记测试', '测试部', now, now)
  personId = Number(person.lastInsertRowid)

  const device = db.prepare(`
    insert into devices
      (public_id, name, status, hmac_secret_enc, heartbeat_interval_sec, created_at, updated_at)
    values (?, ?, 'active', ?, 60, ?, ?)
  `).run('dev_e2e_marks', '标记测试设备', encryptDeviceSecret(secret), now, now)
  const deviceId = Number(device.lastInsertRowid)

  db.prepare(`
    insert into device_tokens (device_id, token_hash, token_prefix, label, created_at)
    values (?, ?, ?, ?, ?)
  `).run(deviceId, tokenHash, token.slice(0, 12), 'e2e', now)

  db.prepare(`
    insert into users (username, password_hash, provider, external_id, name, email, role, status, created_at)
    values (?, ?, 'local', ?, 'E2E Admin', 'e2e-marks@example.com', 'admin', 'active', ?)
  `).run('e2e-marks-admin', hashLocalPassword(adminPassword), 'e2e-marks-admin', now)

  const login = await nuxtFetch('/api/auth/password/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login: 'e2e-marks-admin', password: adminPassword }),
  })
  expect(login.status).toBe(200)
  const cookies = login.headers.getSetCookie?.() ?? [login.headers.get('set-cookie') ?? '']
  sessionCookie = cookies
    .map(cookie => cookie.split(';')[0])
    .find(cookie => cookie.startsWith('nuxt-auth-session=')) ?? ''
  expect(sessionCookie).toBeTruthy()
})

afterAll(() => {
  db?.close()
  for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true })
})

describe('attendance marks e2e', () => {
  let firstSlotKey = ''
  let slotMarkId = 0

  it('marks a slot reason for a person without machine records', async () => {
    const sheet = await getSheetRow()
    firstSlotKey = sheet.slots[0].key

    const { status, data } = await request('/api/admin/attendance/marks', {
      body: { personId, date: today, slotKey: firstSlotKey, reason: 'leave', note: '家里有事' },
    })
    expect(status).toBe(200)
    expect(data.created).toBe(true)
    expect(data.mark.reason).toBe('leave')
    expect(data.mark.note).toBe('家里有事')
    slotMarkId = data.mark.id
  })

  it('shows the mark in the attendance sheet and person history', async () => {
    const sheet = await getSheetRow()
    const row = sheet.rows.find((item: any) => item.person.id === personId)
    expect(row.marks.slots[firstSlotKey].reason).toBe('leave')
    expect(row.marks.slots[firstSlotKey].note).toBe('家里有事')
    expect(row.marks.day).toBeNull()

    const { status, data } = await request(`/api/admin/persons/${personId}/marks`)
    expect(status).toBe(200)
    expect(data.marks).toHaveLength(1)
    expect(data.marks[0].reason).toBe('leave')
    expect(data.marks[0].slotLabel).toBeTruthy()
  })

  it('updates the same-scope mark instead of creating a duplicate', async () => {
    const { status, data } = await request('/api/admin/attendance/marks', {
      body: { personId, date: today, slotKey: firstSlotKey, reason: 'sick', note: '感冒发烧' },
    })
    expect(status).toBe(200)
    expect(data.created).toBe(false)
    expect(data.mark.id).toBe(slotMarkId)
    expect(data.mark.reason).toBe('sick')
  })

  it('allows marking alongside machine records and machine check-ins still work', async () => {
    const sheet = await getSheetRow()
    const slot = sheet.slots.find((item: any) => item.key === firstSlotKey)
    const startMs = Date.parse(`${today}T00:00:00+08:00`)
    const occurredAt = new Date(startMs + (slot.startMinute + 15) * 60_000).toISOString()

    const event = await request('/api/device/events', {
      device: true,
      body: { personUid: 'E2E-MARK-1', occurredAt, clientEventId: randomUUID(), direction: 'in' },
    })
    expect(event.status).toBe(201)

    // 有机器记录后仍可单独标记（并存显示，带警告在前端呈现）
    const marked = await request('/api/admin/attendance/marks', {
      body: { personId, date: today, slotKey: firstSlotKey, reason: 'business', note: '上午在外办事' },
    })
    expect(marked.status).toBe(200)
    expect(marked.data.mark.reason).toBe('business')

    const sheetAfter = await getSheetRow()
    const row = sheetAfter.rows.find((item: any) => item.person.id === personId)
    expect(row.slots[firstSlotKey].state).toBe('present')
    expect(row.marks.slots[firstSlotKey].reason).toBe('business')

    // 标记后机器仍可继续签到
    const again = await request('/api/device/events', {
      device: true,
      body: { personUid: 'E2E-MARK-1', occurredAt, clientEventId: randomUUID(), direction: 'in' },
    })
    expect(again.status).toBe(201)
  })

  it('supports a whole-day mark coexisting with a slot mark', async () => {
    const { status, data } = await request('/api/admin/attendance/marks', {
      body: { personId, date: today, slotKey: '', reason: 'remote', note: '居家办公' },
    })
    expect(status).toBe(200)
    expect(data.mark.slotKey).toBe('')

    const sheet = await getSheetRow()
    const row = sheet.rows.find((item: any) => item.person.id === personId)
    expect(row.marks.day.reason).toBe('remote')
    expect(row.marks.slots[firstSlotKey].reason).toBe('business')
  })

  it('rejects invalid reason, unknown person and unknown slot', async () => {
    const badReason = await request('/api/admin/attendance/marks', {
      body: { personId, date: today, slotKey: firstSlotKey, reason: 'nope' },
    })
    expect(badReason.status).toBe(400)

    const badPerson = await request('/api/admin/attendance/marks', {
      body: { personId: 999999, date: today, slotKey: firstSlotKey, reason: 'leave' },
    })
    expect(badPerson.status).toBe(404)

    const badSlot = await request('/api/admin/attendance/marks', {
      body: { personId, date: today, slotKey: 'no-such-slot', reason: 'leave' },
    })
    expect(badSlot.status).toBe(422)
  })

  it('deletes a mark and reports 404 afterwards', async () => {
    const { status } = await request(`/api/admin/attendance/marks/${slotMarkId}`, { method: 'DELETE' })
    expect(status).toBe(200)

    const sheet = await getSheetRow()
    const row = sheet.rows.find((item: any) => item.person.id === personId)
    expect(row.marks.slots[firstSlotKey]).toBeUndefined()

    const again = await request(`/api/admin/attendance/marks/${slotMarkId}`, { method: 'DELETE' })
    expect(again.status).toBe(404)
  })
})
