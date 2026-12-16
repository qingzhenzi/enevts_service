import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setup, fetch as nuxtFetch } from '@nuxt/test-utils/e2e'
import Database from 'better-sqlite3'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { encryptDeviceSecret } from '../../server/utils/crypto'

const appSecret = 'e2e-device-app-secret-0123456789'
const dbPath = resolve('data/e2e.db')
const port = 3199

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

const token = `evt_${randomBytes(32).toString('base64url')}`
const secret = `evt_hmac_${randomBytes(32).toString('base64url')}`
const tokenHash = createHash('sha256').update(token).digest('hex')

let db: Database.Database
let deviceId: number

function sign(path: string, body = '', method = 'POST') {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const nonce = randomBytes(12).toString('hex')
  const bodyHash = createHash('sha256').update(body).digest('hex')
  const payload = `${method}\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`
  const signature = createHmac('sha256', secret).update(payload).digest('hex')

  return { timestamp, nonce, signature }
}

function authHeaders(path: string, body = '', extra: Record<string, string> = {}) {
  const { timestamp, nonce, signature } = sign(path, body)
  return {
    authorization: `Bearer ${token}`,
    'x-timestamp': timestamp,
    'x-nonce': nonce,
    'x-signature': signature,
    ...extra,
  }
}

async function request(path: string, options: { method?: string, body?: string, headers?: Record<string, string> } = {}) {
  const response = await nuxtFetch(path, {
    method: options.method ?? 'POST',
    body: options.body || undefined,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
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

async function post(path: string, body = '', headers: Record<string, string> = {}) {
  return request(path, { method: 'POST', body, headers })
}

beforeAll(() => {
  db = new Database(dbPath)
  db.pragma('foreign_keys = ON')

  const now = Math.floor(Date.now() / 1000)

  db.prepare(`
    insert into persons (code, uid, name, department, status, created_at, updated_at)
    values (?, ?, ?, ?, 'active', ?, ?)
  `).run('per_e2e0000001', 'E2E-1', '端到端测试', '测试部', now, now)
  db.prepare(`
    insert into persons (code, uid, name, department, status, created_at, updated_at)
    values (?, ?, ?, ?, 'active', ?, ?)
  `).run('per_e2e0000002', 'E2E-COOL', '冷却测试', '测试部', now, now)

  const encrypted = encryptDeviceSecret(secret)
  const inserted = db.prepare(`
    insert into devices
      (public_id, name, status, hmac_secret_enc, heartbeat_interval_sec, created_at, updated_at)
    values (?, ?, 'active', ?, 60, ?, ?)
  `).run('dev_e2e', 'E2E 设备', encrypted, now, now)

  deviceId = Number(inserted.lastInsertRowid)

  db.prepare(`
    insert into device_tokens (device_id, token_hash, token_prefix, label, created_at)
    values (?, ?, ?, ?, ?)
  `).run(deviceId, tokenHash, token.slice(0, 12), 'e2e', now)
})

afterAll(() => {
  db?.close()
})

describe('device api e2e', () => {
  it('serves health', async () => {
    const response = await request('/health', { method: 'GET' })
    expect(response.status).toBe(200)
  })

  it('rejects a request without a signature', async () => {
    const { status } = await post('/api/device/heartbeat', '', { authorization: `Bearer ${token}` })
    expect(status).toBe(401)
  })

  it('accepts a signed heartbeat', async () => {
    const { status, data } = await post('/api/device/heartbeat', '', authHeaders('/api/device/heartbeat'))
    expect(status).toBe(200)
    expect(data.ok).toBe(true)
    expect(data.device.publicId).toBe('dev_e2e')
  })

  it('rejects replayed nonces', async () => {
    const headers = authHeaders('/api/device/heartbeat')
    expect((await post('/api/device/heartbeat', '', headers)).status).toBe(200)
    expect((await post('/api/device/heartbeat', '', headers)).status).toBe(401)
  })

  it('rejects a tampered body', async () => {
    const body = JSON.stringify({ personUid: 'E2E-1', occurredAt: new Date().toISOString() })
    const headers = authHeaders('/api/device/events', body)

    const { status } = await post('/api/device/events', body + ' ', headers)
    expect(status).toBe(401)
  })

  it('records a check-in', async () => {
    const body = JSON.stringify({
      personUid: 'E2E-1',
      occurredAt: new Date().toISOString(),
      clientEventId: randomUUID(),
    })

    const { status, data } = await post('/api/device/events', body, authHeaders('/api/device/events', body))
    expect(status).toBe(201)
    expect(data.deduplicated).toBe(false)
    expect(typeof data.eventId).toBe('number')
  })

  it('deduplicates the same clientEventId', async () => {
    const body = JSON.stringify({
      personUid: 'E2E-1',
      occurredAt: new Date().toISOString(),
      clientEventId: 'e2e-fixed-id',
    })

    const first = await post('/api/device/events', body, authHeaders('/api/device/events', body))
    const second = await post('/api/device/events', body, authHeaders('/api/device/events', body))

    expect(first.status).toBe(201)
    expect(second.status).toBe(200)
    expect(second.data.deduplicated).toBe(true)
    expect(second.data.eventId).toBe(first.data.eventId)
  })

  it('blocks duplicate face check-ins within a time slot', async () => {
    const shanghaiDay = new Date(Date.now() + 8 * 3_600_000 - 86_400_000)
      .toISOString()
      .slice(0, 10)
    const body = (clientEventId: string, occurredAt: string, direction = 'in', method = 'face') => JSON.stringify({
      personUid: 'E2E-COOL',
      clientEventId,
      occurredAt,
      direction,
      meta: { method },
    })

    const morning = `${shanghaiDay}T02:00:00.000Z`
    const noon = `${shanghaiDay}T04:30:00.000Z`

    const firstBody = body(randomUUID(), morning)
    const first = await post('/api/device/events', firstBody, authHeaders('/api/device/events', firstBody))
    expect(first.status).toBe(201)
    expect(first.data.alreadyScanned).toBe(false)

    const secondBody = body(randomUUID(), morning)
    const second = await post('/api/device/events', secondBody, authHeaders('/api/device/events', secondBody))
    expect(second.status).toBe(200)
    expect(second.data.alreadyScanned).toBe(true)
    expect(second.data.deduplicated).toBe(true)
    expect(second.data.eventId).toBe(first.data.eventId)
    expect(second.data.slot.label).toBe('上午')
    expect(second.data.message).toContain('同一时间段请勿重复打卡')

    const outBody = body(randomUUID(), morning, 'out')
    const out = await post('/api/device/events', outBody, authHeaders('/api/device/events', outBody))
    expect(out.status).toBe(200)
    expect(out.data.alreadyScanned).toBe(true)

    const pinBody = body(randomUUID(), morning, 'in', 'pin')
    const pin = await post('/api/device/events', pinBody, authHeaders('/api/device/events', pinBody))
    expect(pin.status).toBe(201)

    const nextSlotBody = body(randomUUID(), noon)
    const nextSlot = await post(
      '/api/device/events',
      nextSlotBody,
      authHeaders('/api/device/events', nextSlotBody),
    )
    expect(nextSlot.status).toBe(201)
  })

  it('accepts a meta payload up to 128 KB', async () => {
    const body = JSON.stringify({
      personUid: 'E2E-1',
      occurredAt: new Date().toISOString(),
      clientEventId: randomUUID(),
      meta: { data: 'x'.repeat(100 * 1024) },
    })

    const { status, data } = await post('/api/device/events', body, authHeaders('/api/device/events', body))
    expect(status).toBe(201)
    expect(typeof data.eventId).toBe('number')
  })

  it('rejects a meta payload over 128 KB', async () => {
    const body = JSON.stringify({
      personUid: 'E2E-1',
      occurredAt: new Date().toISOString(),
      clientEventId: randomUUID(),
      meta: { data: 'x'.repeat(140 * 1024) },
    })

    const { status } = await post('/api/device/events', body, authHeaders('/api/device/events', body))
    expect(status).toBe(413)
  })

  it('stores an explicit direction', async () => {
    const body = JSON.stringify({
      personUid: 'E2E-1',
      occurredAt: new Date().toISOString(),
      clientEventId: randomUUID(),
      direction: 'in',
    })

    const { status, data } = await post('/api/device/events', body, authHeaders('/api/device/events', body))
    expect(status).toBe(201)
    expect(data.direction).toBe('in')

    const row = db.prepare('select direction from checkin_events where id = ?').get(data.eventId)
    expect(row.direction).toBe('in')
  })

  it('reads direction from meta and normalizes aliases', async () => {
    const body = JSON.stringify({
      personUid: 'E2E-1',
      occurredAt: new Date().toISOString(),
      clientEventId: randomUUID(),
      meta: { direction: 'leave', method: 'face' },
    })

    const { status, data } = await post('/api/device/events', body, authHeaders('/api/device/events', body))
    expect(status).toBe(201)
    expect(data.direction).toBe('out')

    const row = db.prepare('select direction, meta from checkin_events where id = ?').get(data.eventId)
    expect(row.direction).toBe('out')
    expect(JSON.parse(row.meta).method).toBe('face')
  })

  it('rejects an invalid direction', async () => {
    const body = JSON.stringify({
      personUid: 'E2E-1',
      occurredAt: new Date().toISOString(),
      direction: 'sideways',
    })

    const { status } = await post('/api/device/events', body, authHeaders('/api/device/events', body))
    expect(status).toBe(400)
  })

  it('returns unknown_person for an unknown uid', async () => {
    const body = JSON.stringify({ personUid: 'NOPE', occurredAt: new Date().toISOString() })
    const { status, data } = await post('/api/device/events', body, authHeaders('/api/device/events', body))

    expect(status).toBe(422)
    expect(data.data.code).toBe('unknown_person')
  })

  it('rejects events too far in the future', async () => {
    const body = JSON.stringify({
      personUid: 'E2E-1',
      occurredAt: new Date(Date.now() + 3_600_000).toISOString(),
    })
    const { status, data } = await post('/api/device/events', body, authHeaders('/api/device/events', body))

    expect(status).toBe(422)
    expect(data.data.code).toBe('clock_skew_ahead')
  })

  it('protects admin endpoints without a session', async () => {
    const response = await request('/api/admin/devices', { method: 'GET' })
    expect(response.status).toBe(401)
  })

  it('lets a device read and update the server-side face time slots', async () => {
    const path = '/api/device/attendance-slots'
    const getSigned = sign(path, '', 'GET')
    const getResponse = await request(path, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        'x-timestamp': getSigned.timestamp,
        'x-nonce': getSigned.nonce,
        'x-signature': getSigned.signature,
      },
    })
    expect(getResponse.status).toBe(200)
    expect(Array.isArray(getResponse.data.slots)).toBe(true)
    expect(getResponse.data.custom).toBe(false)

    const body = JSON.stringify({
      attendanceSlots: [
        { key: 'night', label: '夜班', startMinute: 18 * 60, endMinute: 24 * 60 },
      ],
    })
    const patchSigned = sign(path, body, 'PATCH')
    const patchResponse = await request(path, {
      method: 'PATCH',
      body,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-timestamp': patchSigned.timestamp,
        'x-nonce': patchSigned.nonce,
        'x-signature': patchSigned.signature,
      },
    })
    expect(patchResponse.status).toBe(200)
    expect(patchResponse.data.slots[0].label).toBe('夜班')
    expect(patchResponse.data.slots[0].startMinute).toBe(18 * 60)
    expect(patchResponse.data.custom).toBe(true)
    expect(patchResponse.data.fallbackSlots[0].label).toBe('上午')

    const shanghaiDay = new Date(Date.now() + 8 * 3_600_000 - 86_400_000)
      .toISOString()
      .slice(0, 10)
    const nightBody = () => JSON.stringify({
      personUid: 'E2E-COOL',
      occurredAt: `${shanghaiDay}T11:00:00.000Z`,
      clientEventId: randomUUID(),
      direction: 'in',
      meta: { method: 'face' },
    })
    const firstBody = nightBody()
    const first = await post('/api/device/events', firstBody, authHeaders('/api/device/events', firstBody))
    expect(first.status).toBe(201)
    const secondBody = nightBody()
    const second = await post('/api/device/events', secondBody, authHeaders('/api/device/events', secondBody))
    expect(second.status).toBe(200)
    expect(second.data.slot.label).toBe('夜班')
  })

  it('serves the web documentation', async () => {
    const integration = await nuxtFetch('/docs/integration')
    expect(integration.status).toBe(200)
    expect(await integration.text()).toContain('id="__nuxt"')

    const api = await nuxtFetch('/docs/api')
    expect(api.status).toBe(200)
    expect(await api.text()).toContain('id="__nuxt"')
  })
})
