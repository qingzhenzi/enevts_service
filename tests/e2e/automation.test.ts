import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setup, fetch as nuxtFetch } from '@nuxt/test-utils/e2e'
import Database from 'better-sqlite3'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { encryptDeviceSecret } from '../../server/utils/crypto'

/**
 * 门锁联动端到端：
 * 打卡（access.verified）→ 规则命中 → WS 下发 door.unlock → 假门锁 ack → 终端拿到 unlocked。
 * 还覆盖：未配联动不返回 unlock、ack 超时返回 pending、unlock-status 长轮询在迟到 ack 时唤醒。
 *
 * 只使用设备 HMAC + WS，不依赖管理员 session / 人脸回执。
 */
const appSecret = 'e2e-automation-app-secret-0123456789'
const dbPath = resolve('data/e2e-automation.db')
const port = 3196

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
    AUTOMATION_UNLOCK_ACK_TIMEOUT_MS: '1200',
  },
})

const terminalToken = `evt_${randomBytes(32).toString('base64url')}`
const terminalSecret = `evt_hmac_${randomBytes(32).toString('base64url')}`
const doorToken = `evt_${randomBytes(32).toString('base64url')}`
const doorSecret = `evt_hmac_${randomBytes(32).toString('base64url')}`

let db: Database.Database
let terminalId: number
let doorId: number

function sign(token: string, secret: string, path: string, body = '', method = 'POST') {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const nonce = randomBytes(12).toString('hex')
  const bodyHash = createHash('sha256').update(body).digest('hex')
  const payload = `${method}\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`
  const signature = createHmac('sha256', secret).update(payload).digest('hex')
  return {
    authorization: `Bearer ${token}`,
    'x-timestamp': timestamp,
    'x-nonce': nonce,
    'x-signature': signature,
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

function insertDevice(input: {
  publicId: string
  name: string
  kind: string
  transport: string
  capabilities: string[]
  token: string
  secret: string
}) {
  const now = Math.floor(Date.now() / 1000)
  const inserted = db.prepare(`
    insert into devices
      (public_id, name, status, hmac_secret_enc, heartbeat_interval_sec, kind, transport, capabilities, created_at, updated_at)
    values (?, ?, 'active', ?, 60, ?, ?, ?, ?, ?)
  `).run(
    input.publicId,
    input.name,
    encryptDeviceSecret(input.secret),
    input.kind,
    input.transport,
    JSON.stringify(input.capabilities),
    now,
    now,
  )
  const deviceId = Number(inserted.lastInsertRowid)
  db.prepare(`
    insert into device_tokens (device_id, token_hash, token_prefix, label, created_at)
    values (?, ?, ?, ?, ?)
  `).run(deviceId, createHash('sha256').update(input.token).digest('hex'), input.token.slice(0, 12), 'e2e', now)
  return deviceId
}

function insertPerson(uid: string, name: string) {
  const now = Math.floor(Date.now() / 1000)
  const inserted = db.prepare(`
    insert into persons (code, uid, name, department, status, created_at, updated_at)
    values (?, ?, ?, '测试部', 'active', ?, ?)
  `).run(`per_${uid}`, uid, name, now, now)
  return Number(inserted.lastInsertRowid)
}

function insertUnlockRule(terminal: number, door: number) {
  const now = Math.floor(Date.now() / 1000)
  const rule = db.prepare(`
    insert into automation_rules
      (name, enabled, priority, trigger, conditions, cooldown_ms, version, created_at, updated_at)
    values ('打卡开锁', 1, 100, ?, '[]', 0, 1, ?, ?)
  `).run(
    JSON.stringify({ type: 'access.verified', params: { terminalDeviceId: terminal } }),
    now,
    now,
  )
  const ruleId = Number(rule.lastInsertRowid)
  db.prepare(`
    insert into automation_rule_actions
      (rule_id, seq, device_id, type, params, delay_ms, timeout_ms, retries)
    values (?, 1, ?, 'door.unlock', ?, 0, 2000, 1)
  `).run(ruleId, door, JSON.stringify({ durationMs: 3000 }))
  return ruleId
}

function wsHello(token: string, secret: string) {
  const ts = String(Math.floor(Date.now() / 1000))
  const nonce = randomBytes(12).toString('hex')
  const bodyHash = createHash('sha256').update('').digest('hex')
  const payload = `WS\n/api/device/ws\n${ts}\n${nonce}\n${bodyHash}`
  const sig = createHmac('sha256', secret).update(payload).digest('hex')
  return { type: 'hello', v: 1, token, ts, nonce, sig }
}

async function connectFakeLock(token: string, secret: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/device/ws`)
  const queue: any[] = []
  const waiters: Array<(value: any) => void> = []

  socket.addEventListener('message', (event) => {
    let parsed: any = null
    try {
      parsed = JSON.parse(String((event as MessageEvent).data))
    } catch {
      parsed = { type: 'invalid' }
    }
    const waiter = waiters.shift()
    if (waiter) waiter(parsed)
    else queue.push(parsed)
  })

  function next(timeoutMs = 10_000): Promise<any> {
    if (queue.length) return Promise.resolve(queue.shift())
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => rejectPromise(new Error('ws message timeout')), timeoutMs)
      waiters.push((value) => {
        clearTimeout(timer)
        resolvePromise(value)
      })
    })
  }

  await new Promise<void>((resolvePromise, rejectPromise) => {
    socket.addEventListener('open', () => resolvePromise(), { once: true })
    socket.addEventListener('error', (event) => rejectPromise(new Error(`ws error: ${String(event)}`)), { once: true })
  })

  socket.send(JSON.stringify(wsHello(token, secret)))
  const hello = await next()
  expect(hello.type).toBe('hello.ok')

  return { socket, next }
}

beforeAll(() => {
  db = new Database(dbPath)
  db.pragma('foreign_keys = ON')

  insertPerson('CARD-1', '刷卡测试一')
  insertPerson('CARD-2', '刷卡测试二')

  terminalId = insertDevice({
    publicId: 'dev_automation_terminal',
    name: '联动终端',
    kind: 'terminal',
    transport: 'http',
    capabilities: ['face.verify', 'face.identify'],
    token: terminalToken,
    secret: terminalSecret,
  })

  doorId = insertDevice({
    publicId: 'dev_automation_door',
    name: '联动门锁',
    kind: 'door',
    transport: 'ws',
    capabilities: ['door.unlock', 'door.hold', 'door.state'],
    token: doorToken,
    secret: doorSecret,
  })
})

afterAll(() => {
  db?.close()
})

describe('automation e2e', () => {
  it('unlocks via a WS lock ack and returns unlocked to the check-in caller', async () => {
    insertUnlockRule(terminalId, doorId)
    const lock = await connectFakeLock(doorToken, doorSecret)

    const body = JSON.stringify({
      personUid: 'CARD-1',
      occurredAt: new Date().toISOString(),
      clientEventId: randomUUID(),
      meta: { method: 'card' },
    })

    const pending = request('/api/device/events', {
      body,
      headers: sign(terminalToken, terminalSecret, '/api/device/events', body),
    })

    const command = await lock.next()
    expect(command.type).toBe('command')
    expect(command.params?.durationMs).toBe(3000)

    lock.socket.send(JSON.stringify({
      type: 'ack',
      id: command.id,
      ok: true,
      at: new Date().toISOString(),
      durationMs: 3000,
    }))

    const { status, data } = await pending
    expect(status).toBe(201)
    expect(data.unlock?.actionId).toBe(command.id)
    expect(data.unlock?.status).toBe('unlocked')
    expect(data.unlock?.doorDeviceId).toBe(doorId)

    lock.socket.close()
  })

  it('does not return unlock when the rule is disabled (check-in-only device)', async () => {
    db.prepare('update automation_rules set enabled = 0').run()

    const body = JSON.stringify({
      personUid: 'CARD-1',
      occurredAt: new Date().toISOString(),
      clientEventId: randomUUID(),
      meta: { method: 'card' },
    })

    const { status, data } = await request('/api/device/events', {
      body,
      headers: sign(terminalToken, terminalSecret, '/api/device/events', body),
    })

    expect(status).toBe(201)
    expect(data.unlock).toBeUndefined()

    db.prepare('update automation_rules set enabled = 1').run()
  })

  it('returns pending on ack timeout and long-polls a late ack to unlocked', async () => {
    const lock = await connectFakeLock(doorToken, doorSecret)

    const body = JSON.stringify({
      personUid: 'CARD-2',
      occurredAt: new Date().toISOString(),
      clientEventId: randomUUID(),
      meta: { method: 'card' },
    })

    const pending = request('/api/device/events', {
      body,
      headers: sign(terminalToken, terminalSecret, '/api/device/events', body),
    })

    const command = await lock.next()
    expect(command.type).toBe('command')

    const { status, data } = await pending
    expect(status).toBe(201)
    expect(data.unlock?.status).toBe('pending')
    expect(data.unlock?.actionId).toBe(command.id)

    const actionId = String(data.unlock.actionId)
    const statusPath = `/api/device/unlock-status?actionId=${encodeURIComponent(actionId)}&waitMs=3000`
    const polled = request(statusPath, {
      method: 'GET',
      headers: sign(terminalToken, terminalSecret, statusPath, '', 'GET'),
    })

    setTimeout(() => {
      lock.socket.send(JSON.stringify({
        type: 'ack',
        id: actionId,
        ok: true,
        at: new Date().toISOString(),
        durationMs: 3000,
      }))
    }, 200)

    const polledResponse = await polled
    expect(polledResponse.status).toBe(200)
    expect(polledResponse.data.status).toBe('unlocked')

    lock.socket.close()
  })

  it('requires device signature for unlock-status', async () => {
    const response = await request('/api/device/unlock-status?actionId=missing', { method: 'GET' })
    expect(response.status).toBe(401)
  })
})
