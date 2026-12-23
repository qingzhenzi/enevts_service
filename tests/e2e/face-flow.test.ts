import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setup, fetch as nuxtFetch } from '@nuxt/test-utils/e2e'
import Database from 'better-sqlite3'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { encryptDeviceSecret } from '../../server/utils/crypto'
import { hashLocalPassword } from '../../server/utils/password'
import {
  generateFaceKeyPair,
  hashEnrollCode,
  issueFaceResult,
  loadFacePrivateKey,
  loadFacePublicKey,
  verifyFaceResult,
  verifyFaceTicket,
} from '../../shared/face-protocol'

const appSecret = 'e2e-face-flow-app-secret-0123456789'
const dbPath = resolve('data/e2e-face-flow.db')
const faceDbPath = resolve('data/e2e-face-flow-service.db')
const port = 3197
const facePort = 3196
const faceBaseUrl = `http://127.0.0.1:${facePort}`

const control = generateFaceKeyPair()
const face = generateFaceKeyPair()
const ticketPublic = loadFacePublicKey(control.publicKey)
const resultPublic = loadFacePublicKey(face.publicKey)
const facePrivate = loadFacePrivateKey(face.privateKey)
const masterKey = randomBytes(32).toString('base64url')

process.env.NUXT_APP_SECRET = appSecret

for (const suffix of ['', '-wal', '-shm']) {
  rmSync(dbPath + suffix, { force: true })
  rmSync(faceDbPath + suffix, { force: true })
}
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
    FACE_ENABLED: 'true',
    FACE_SERVICE_URL: faceBaseUrl,
    // 测试里直接以 HTTP 客户端调人脸服务，显式给出绝对地址；生产默认是同源相对路径 /face。
    FACE_DEVICE_URL: faceBaseUrl,
    FACE_TICKET_PRIVATE_KEY: control.privateKey,
    FACE_TICKET_KID: 'flow-ticket',
    FACE_RESULT_PUBLIC_KEY: face.publicKey,
    FACE_RESULT_KID: 'flow-result',
    FACE_TICKET_TTL_SEC: '60',
    FACE_IDENTIFY_ENABLED: 'true',
    FACE_DEFAULT_GROUP: 'e2e-group',
  },
})

const token = `evt_${randomBytes(32).toString('base64url')}`
const secret = `evt_hmac_${randomBytes(32).toString('base64url')}`
const tokenHash = createHash('sha256').update(token).digest('hex')

const image = `data:image/jpeg;base64,${Buffer.from('MOCKFACE:flow-person\n' + 'x'.repeat(200)).toString('base64')}`
const otherImage = `data:image/jpeg;base64,${Buffer.from('MOCKFACE:flow-other\n' + 'y'.repeat(200)).toString('base64')}`

let db: Database.Database
let deviceId: number
let personId: number
let subjectId: string
let faceProc: ChildProcess | null = null

const adminPassword = 'E2E-admin-Pass-1234'
let faceLog = ''

function sign(path: string, body = '', method = 'POST') {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const nonce = randomBytes(12).toString('hex')
  const bodyHash = createHash('sha256').update(body).digest('hex')
  const payload = `${method}\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`
  const signature = createHmac('sha256', secret).update(payload).digest('hex')
  return { timestamp, nonce, signature }
}

function authHeaders(path: string, body = '') {
  const { timestamp, nonce, signature } = sign(path, body)
  return {
    authorization: `Bearer ${token}`,
    'x-timestamp': timestamp,
    'x-nonce': nonce,
    'x-signature': signature,
  }
}

async function post(path: string, body = '', headers: Record<string, string> = {}) {
  const response = await nuxtFetch(path, {
    method: 'POST',
    body: body || undefined,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...headers,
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

async function faceCall(path: string, bearer: string, body: unknown) {
  const response = await fetch(`${faceBaseUrl}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bearer}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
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

async function waitForFace() {
  for (let i = 0; i < 100; i++) {
    try {
      const response = await fetch(`${faceBaseUrl}/health`)
      if (response.ok) return
    } catch {
      // 还没起来
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`face service 未启动：\n${faceLog}`)
}

beforeAll(async () => {
  faceProc = spawn(process.execPath, ['face-service/src/server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      FACE_HOST: '127.0.0.1',
      FACE_PORT: String(facePort),
      FACE_DB_PATH: faceDbPath,
      FACE_PROVIDER: 'mock',
      FACE_TICKET_PUBLIC_KEY: control.publicKey,
      FACE_TICKET_KID: 'flow-ticket',
      FACE_RESULT_PRIVATE_KEY: face.privateKey,
      FACE_RESULT_KID: 'flow-result',
      FACE_MASTER_KEY: masterKey,
      FACE_IDENTIFY_ENABLED: 'true',
      FACE_IDENTIFY_THRESHOLD: '0.5',
      FACE_DEFAULT_GROUP: 'e2e-group',
      FACE_LIVENESS_REQUIRED: 'true',
      FACE_RATE_LIMIT_PER_MIN: '1000',
      FACE_RATE_LIMIT_PER_IP_PER_MIN: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  faceProc.stdout?.on('data', (chunk) => { faceLog += chunk.toString() })
  faceProc.stderr?.on('data', (chunk) => { faceLog += chunk.toString() })
  await waitForFace()

  db = new Database(dbPath)
  db.pragma('foreign_keys = ON')
  const now = Math.floor(Date.now() / 1000)

  const person = db.prepare(`
    insert into persons (code, uid, name, department, status, created_at, updated_at)
    values (?, ?, ?, ?, 'active', ?, ?)
  `).run('per_face_flow_1', 'FACE-1', '人脸流程测试', '测试部', now, now)
  personId = Number(person.lastInsertRowid)

  const device = db.prepare(`
    insert into devices
      (public_id, name, status, hmac_secret_enc, heartbeat_interval_sec, meta, created_at, updated_at)
    values (?, ?, 'active', ?, 60, ?, ?, ?)
  `).run('dev_face_flow', '人脸流程设备', encryptDeviceSecret(secret), JSON.stringify({ faceGroup: 'e2e-group', faceMode: 'both', securityLevel: 'L1', frameMode: 'off' }), now, now)
  deviceId = Number(device.lastInsertRowid)

  db.prepare(`
    insert into device_tokens (device_id, token_hash, token_prefix, label, created_at)
    values (?, ?, ?, ?, ?)
  `).run(deviceId, tokenHash, token.slice(0, 12), 'e2e-face', now)

  subjectId = randomUUID()
  db.prepare(`
    insert into face_subjects
      (person_id, subject_id, group_id, status, consent_version, consent_at, retention_until, created_at, updated_at)
    values (?, ?, 'e2e-group', 'pending', 'e2e-v1', ?, ?, ?, ?)
  `).run(personId, subjectId, now, now + 365 * 86_400, now, now)

  db.prepare(`
    insert into face_enroll_codes
      (person_id, code_hash, code_prefix, expires_at, created_at)
    values (?, ?, ?, ?, ?)
  `).run(personId, hashEnrollCode(appSecret, 'E2E-FACE-1'), 'E2EF', now + 600, now)

  db.prepare(`
    insert into users (username, password_hash, provider, external_id, name, email, role, status, created_at)
    values (?, ?, 'local', ?, 'E2E Admin', 'e2e-admin@example.com', 'admin', 'active', ?)
  `).run('e2e-admin', hashLocalPassword(adminPassword), 'e2e-admin', now)
})

afterAll(() => {
  faceProc?.kill('SIGTERM')
  db?.close()
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(dbPath + suffix, { force: true })
    rmSync(faceDbPath + suffix, { force: true })
  }
})

describe('cross-service face flow', () => {
  it('enrolls through the face service and returns a signed receipt', async () => {
    const body = JSON.stringify({ code: 'E2E-FACE-1' })
    const ticketResponse = await post('/api/device/face/enroll-ticket', body, authHeaders('/api/device/face/enroll-ticket', body))
    expect(ticketResponse.status).toBe(200)
    expect(ticketResponse.data.faceServiceUrl).toBe(faceBaseUrl)
    expect(ticketResponse.data.ticket).toBeTruthy()

    const enrolled = await faceCall('/v1/enroll', ticketResponse.data.ticket, { image })
    expect(enrolled.status).toBe(201)

    const resultBody = JSON.stringify({ receipt: enrolled.data.receipt })
    const result = await post('/api/device/face/enroll-result', resultBody, authHeaders('/api/device/face/enroll-result', resultBody))
    expect(result.status).toBe(200)
    expect(result.data.enrolled).toBe(true)

    const row = db.prepare('select status, enrolled_at from face_subjects where person_id = ?').get(personId) as any
    expect(row.status).toBe('active')
    expect(row.enrolled_at).toBeTruthy()
  })

  it('rejects enrollment code reuse', async () => {
    const body = JSON.stringify({ code: 'E2E-FACE-1' })
    const response = await post('/api/device/face/enroll-ticket', body, authHeaders('/api/device/face/enroll-ticket', body))
    expect(response.status).toBe(409)
    expect(response.data.data.code).toBe('enroll_code_used')
  })

  it('verifies 1:1 and consumes the challenge once', async () => {
    const challengeBody = JSON.stringify({ personUid: 'FACE-1' })
    const challenge = await post('/api/device/face/verify-challenge', challengeBody, authHeaders('/api/device/face/verify-challenge', challengeBody))
    expect(challenge.status).toBe(200)

    const verified = await faceCall('/v1/verify', challenge.data.ticket, { image })
    expect(verified.status).toBe(200)

    const resultBody = JSON.stringify({ receipt: verified.data.receipt })
    const result = await post('/api/device/face/verify-result', resultBody, authHeaders('/api/device/face/verify-result', resultBody))
    expect(result.status).toBe(200)
    expect(result.data.verified).toBe(true)
    expect(result.data.decision).toBe('match')

    const replay = await post('/api/device/face/verify-result', resultBody, authHeaders('/api/device/face/verify-result', resultBody))
    expect(replay.status).toBe(409)
    expect(replay.data.data.code).toBe('challenge_used')
  })

  it('identifies 1:N within the device group', async () => {
    const challenge = await post('/api/device/face/identify-challenge', '', authHeaders('/api/device/face/identify-challenge'))
    expect(challenge.status).toBe(200)
    expect(challenge.data.mode).toBe('1:N')
    expect(challenge.data.groupId).toBe('e2e-group')

    const identified = await faceCall('/v1/identify', challenge.data.ticket, { image })
    expect(identified.status).toBe(200)

    const resultBody = JSON.stringify({ receipt: identified.data.receipt })
    const result = await post('/api/device/face/identify-result', resultBody, authHeaders('/api/device/face/identify-result', resultBody))
    expect(result.status).toBe(200)
    expect(result.data.verified).toBe(true)
    expect(result.data.decision).toBe('identified')
    expect(result.data.person.uid).toBe('FACE-1')
  })

  it('rejects 1:N challenge when the device face mode is verify', async () => {
    const original = db.prepare('select meta from devices where id = ?').get(deviceId) as { meta: string | null }
    try {
      db.prepare('update devices set meta = ? where id = ?')
        .run(JSON.stringify({ faceGroup: 'e2e-group', faceMode: 'verify' }), deviceId)

      const response = await post('/api/device/face/identify-challenge', '', authHeaders('/api/device/face/identify-challenge'))

      expect(response.status).toBe(403)
      expect(response.data.data.code).toBe('face_identify_disabled_for_device')

      // 未配置 faceMode 的老设备沿用既有行为，只受全局开关约束
      db.prepare('update devices set meta = ? where id = ?')
        .run(JSON.stringify({ faceGroup: 'e2e-group' }), deviceId)

      const legacy = await post('/api/device/face/identify-challenge', '', authHeaders('/api/device/face/identify-challenge'))
      expect(legacy.status).toBe(200)
    } finally {
      // 恢复种子设备的 meta，避免影响后续用例
      db.prepare('update devices set meta = ? where id = ?').run(original.meta, deviceId)
    }
  })

  it('disables 1:N for L2 devices before faceMode and the global switch', async () => {
    const original = db.prepare('select meta from devices where id = ?').get(deviceId) as { meta: string | null }
    try {
      // L2 + faceMode=both：即使全局 FACE_IDENTIFY_ENABLED=true，也必须直接 403
      db.prepare('update devices set meta = ? where id = ?')
        .run(JSON.stringify({ faceGroup: 'e2e-group', faceMode: 'both', securityLevel: 'L2' }), deviceId)
      const identify = await post('/api/device/face/identify-challenge', '', authHeaders('/api/device/face/identify-challenge'))
      expect(identify.status).toBe(403)
      expect(identify.data.data.code).toBe('face_identify_disabled_for_l2')

      // L2 判断先于 faceMode=verify 的设备级拒绝
      db.prepare('update devices set meta = ? where id = ?')
        .run(JSON.stringify({ faceGroup: 'e2e-group', faceMode: 'verify', securityLevel: 'L2' }), deviceId)
      const byFaceMode = await post('/api/device/face/identify-challenge', '', authHeaders('/api/device/face/identify-challenge'))
      expect(byFaceMode.status).toBe(403)
      expect(byFaceMode.data.data.code).toBe('face_identify_disabled_for_l2')

      // 1:1 仍然可以签发，且票据带上设备当前 level
      db.prepare('update devices set meta = ? where id = ?')
        .run(JSON.stringify({ faceGroup: 'e2e-group', faceMode: 'both', securityLevel: 'L2' }), deviceId)
      const body = JSON.stringify({ personUid: 'FACE-1' })
      const challenge = await post('/api/device/face/verify-challenge', body, authHeaders('/api/device/face/verify-challenge', body))
      expect(challenge.status).toBe(200)

      const claims = verifyFaceTicket(challenge.data.ticket, ticketPublic, { kid: 'flow-ticket' })
      expect(claims.level).toBe('L2')
      } finally {
      // 恢复种子设备的安全配置，避免影响后续用例
      db.prepare('update devices set meta = ? where id = ?').run(original.meta, deviceId)
    }
  })

  it('accepts L2-Basic 1:1 (card/PIN + 1:1 + RGB liveness, no IR)', async () => {
    const original = db.prepare('select meta from devices where id = ?').get(deviceId) as { meta: string | null }
    try {
      // L2-Basic：卡/PIN + 1:1 + RGB 活体；本系统不做 IR，回执只带 level。
      db.prepare('update devices set meta = ? where id = ?')
        .run(JSON.stringify({ faceGroup: 'e2e-group', faceMode: 'verify', securityLevel: 'L2' }), deviceId)

      const body = JSON.stringify({ personUid: 'FACE-1' })
      const challenge = await post('/api/device/face/verify-challenge', body, authHeaders('/api/device/face/verify-challenge', body))
      expect(challenge.status).toBe(200)

      const face = await faceCall('/v1/verify', challenge.data.ticket, { image })
      expect(face.status).toBe(200)
      const receipt = verifyFaceResult(face.data.receipt, resultPublic, { kid: 'flow-result' })
      expect(receipt.level).toBe('L2')

      const resultBody = JSON.stringify({ receipt: face.data.receipt })
      const result = await post('/api/device/face/verify-result', resultBody, authHeaders('/api/device/face/verify-result', resultBody))
      expect(result.status).toBe(200)
      expect(result.data.verified).toBe(true)
    } finally {
      db.prepare('update devices set meta = ? where id = ?').run(original.meta, deviceId)
    }
  })

  it('requires multi-frame consensus for frameMode=required devices', async () => {
    const original = db.prepare('select meta from devices where id = ?').get(deviceId) as { meta: string | null }
    try {
      db.prepare('update devices set meta = ? where id = ?')
        .run(JSON.stringify({ faceGroup: 'e2e-group', faceMode: 'verify', securityLevel: 'L1', frameMode: 'required' }), deviceId)

      const body = JSON.stringify({ personUid: 'FACE-1' })
      const challenge = await post('/api/device/face/verify-challenge', body, authHeaders('/api/device/face/verify-challenge', body))
      expect(challenge.status).toBe(200)

      // 票据必须把多帧要求带给终端
      const ticketClaims = verifyFaceTicket(challenge.data.ticket, ticketPublic, { kid: 'flow-ticket' })
      expect(ticketClaims.frameMode).toBe('required')
      expect(ticketClaims.minFrames).toBe(6)
      expect(ticketClaims.minConsistent).toBe(4)

      const now = Math.floor(Date.now() / 1000)
      const receiptBase = {
        sub: ticketClaims.sub,
        jti: ticketClaims.jti,
        challenge: ticketClaims.challenge,
        purpose: 'verify' as const,
        dev: ticketClaims.dev,
        nonce: ticketClaims.nonce,
        outcome: 'match' as const,
        liveness: true,
        iat: now,
        exp: now + 60,
        ...(ticketClaims.group ? { group: ticketClaims.group } : {}),
        ...(ticketClaims.level ? { level: ticketClaims.level } : {}),
      }

      // 直接签一条帧数达标但缺 consensus 的回执：required 必须 403
      const missingConsensus = issueFaceResult({
        ...receiptBase,
        frameCount: 6,
        consistentFrames: 4,
      }, facePrivate, 'flow-result')
      const missingBody = JSON.stringify({ receipt: missingConsensus })
      const rejected = await post('/api/device/face/verify-result', missingBody, authHeaders('/api/device/face/verify-result', missingBody))
      expect(rejected.status).toBe(403)
      expect(rejected.data.data.code).toBe('frame_consensus_required')

      // 补上 consensus 后同一挑战仍可消费（帧校验发生在消费 challenge 之前）
      const accepted = issueFaceResult({
        ...receiptBase,
        frameCount: 6,
        consistentFrames: 4,
        consensus: true,
      }, facePrivate, 'flow-result')
      const acceptedBody = JSON.stringify({ receipt: accepted })
      const result = await post('/api/device/face/verify-result', acceptedBody, authHeaders('/api/device/face/verify-result', acceptedBody))
      expect(result.status).toBe(200)
      expect(result.data.verified).toBe(true)
      expect(result.data.decision).toBe('match')
    } finally {
      db.prepare('update devices set meta = ? where id = ?').run(original.meta, deviceId)
    }
  })

  it('returns verified=false for a multi-frame no_match instead of a frame 403', async () => {
    const original = db.prepare('select meta from devices where id = ?').get(deviceId) as { meta: string | null }
    try {
      db.prepare('update devices set meta = ? where id = ?')
        .run(JSON.stringify({ faceGroup: 'e2e-group', faceMode: 'verify', securityLevel: 'L1', frameMode: 'optional' }), deviceId)
      const body = JSON.stringify({ personUid: 'FACE-1' })
      const challenge = await post('/api/device/face/verify-challenge', body, authHeaders('/api/device/face/verify-challenge', body))
      expect(challenge.status).toBe(200)

      const otherFrames = Array.from({ length: 6 }, (_, i) =>
        `data:image/jpeg;base64,${Buffer.from(`MOCKFACE:flow-other-${i}\n` + 'y'.repeat(200)).toString('base64')}`)
      const face = await faceCall('/v1/verify', challenge.data.ticket, { images: otherFrames })
      expect(face.status).toBe(200)
      const receipt = verifyFaceResult(face.data.receipt, resultPublic, { kid: 'flow-result' })
      expect(receipt.outcome).toBe('no_match')
      expect(receipt.consensus).toBe(false)

      const resultBody = JSON.stringify({ receipt: face.data.receipt })
      const result = await post('/api/device/face/verify-result', resultBody, authHeaders('/api/device/face/verify-result', resultBody))
      expect(result.status).toBe(200)
      expect(result.data.verified).toBe(false)
    } finally {
      db.prepare('update devices set meta = ? where id = ?').run(original.meta, deviceId)
    }
  })

  it('binds result endpoints to the receipt purpose', async () => {
    const body = JSON.stringify({ personUid: 'FACE-1' })
    const challenge = await post('/api/device/face/verify-challenge', body, authHeaders('/api/device/face/verify-challenge', body))
    expect(challenge.status).toBe(200)
    const face = await faceCall('/v1/verify', challenge.data.ticket, { image })
    expect(face.status).toBe(200)
    const resultBody = JSON.stringify({ receipt: face.data.receipt })

    const wrong = await post('/api/device/face/identify-result', resultBody, authHeaders('/api/device/face/identify-result', resultBody))
    expect(wrong.status).toBe(400)
    expect(wrong.data.data.code).toBe('face_purpose_mismatch')

    const right = await post('/api/device/face/verify-result', resultBody, authHeaders('/api/device/face/verify-result', resultBody))
    expect(right.status).toBe(200)
    expect(right.data.verified).toBe(true)
  })

  it('returns verified=false for a different face', async () => {
    const challengeBody = JSON.stringify({ personUid: 'FACE-1' })
    const challenge = await post('/api/device/face/verify-challenge', challengeBody, authHeaders('/api/device/face/verify-challenge', challengeBody))
    expect(challenge.status).toBe(200)

    const noMatch = await faceCall('/v1/verify', challenge.data.ticket, { image: otherImage })
    expect(noMatch.status).toBe(200)

    const resultBody = JSON.stringify({ receipt: noMatch.data.receipt })
    const result = await post('/api/device/face/verify-result', resultBody, authHeaders('/api/device/face/verify-result', resultBody))
    expect(result.status).toBe(200)
    expect(result.data.verified).toBe(false)
    expect(result.data.decision).toBe('no_match')
  })

  it('blocks verification after consent retention expires', async () => {
    const past = Math.floor(Date.now() / 1000) - 10
    db.prepare('update face_subjects set retention_until = ? where person_id = ?').run(past, personId)

    const body = JSON.stringify({ personUid: 'FACE-1' })
    const response = await post('/api/device/face/verify-challenge', body, authHeaders('/api/device/face/verify-challenge', body))
    expect(response.status).toBe(403)
    expect(response.data.data.code).toBe('consent_expired')

    db.prepare('update face_subjects set retention_until = ? where person_id = ?').run(past + 365 * 86_400, personId)
  })

  it('protects the face admin status endpoint', async () => {
    const response = await nuxtFetch('/api/admin/face/status')
    expect(response.status).toBe(401)
  })

  it('rejects face check-ins outside the configured attendance slots', async () => {
    const login = await nuxtFetch('/api/auth/password/login', {
      method: 'POST',
      body: JSON.stringify({ login: 'e2e-admin', password: adminPassword }),
      headers: { 'content-type': 'application/json' },
    })
    expect(login.status).toBe(200)

    const cookies = login.headers.getSetCookie?.() ?? [login.headers.get('set-cookie') ?? '']
    const sessionCookie = cookies
      .map(cookie => cookie.split(';')[0])
      .find(cookie => cookie.startsWith('nuxt-auth-session='))
    expect(sessionCookie).toBeTruthy()

    const settingsPath = '/api/admin/settings'
    const settingsResponse = await nuxtFetch(settingsPath, { headers: { cookie: sessionCookie! } })
    expect(settingsResponse.status).toBe(200)
    const original = await settingsResponse.json() as any

    try {
      const patched = await nuxtFetch(settingsPath, {
        method: 'PATCH',
        headers: { cookie: sessionCookie!, 'content-type': 'application/json' },
        body: JSON.stringify({
          attendanceSlots: [{ key: 'early', label: '早', startMinute: 0, endMinute: 1 }],
        }),
      })
      expect(patched.status).toBe(200)

      const yesterday = new Date(Date.now() - 86_400_000 + 8 * 3_600_000).toISOString().slice(0, 10)
      const body = JSON.stringify({
        personUid: 'FACE-1',
        occurredAt: `${yesterday}T12:00:00+08:00`,
        clientEventId: randomUUID(),
        direction: 'sign',
        meta: { method: 'face' },
      })
      const response = await post('/api/device/events', body, authHeaders('/api/device/events', body))
      expect(response.status).toBe(422)
      expect(response.data.data.code).toBe('outside_attendance_slot')

      // 普通模式（门禁式）不受考勤时段限制，时段外也照常记录
      const plainBody = JSON.stringify({
        personUid: 'FACE-1',
        occurredAt: `${yesterday}T12:00:00+08:00`,
        clientEventId: randomUUID(),
        direction: 'in',
        meta: { method: 'face' },
      })
      const plain = await post('/api/device/events', plainBody, authHeaders('/api/device/events', plainBody))
      expect(plain.status).toBe(201)
    } finally {
      const restored = await nuxtFetch(settingsPath, {
        method: 'PATCH',
        headers: { cookie: sessionCookie!, 'content-type': 'application/json' },
        body: JSON.stringify({ attendanceSlots: original.settings.attendanceSlots }),
      })
      expect(restored.status).toBe(200)
    }
  })

  it('deletes the enrolled face through the admin API and refuses further verification', async () => {
    const login = await nuxtFetch('/api/auth/password/login', {
      method: 'POST',
      body: JSON.stringify({ login: 'e2e-admin', password: adminPassword }),
      headers: { 'content-type': 'application/json' },
    })
    expect(login.status).toBe(200)

    const cookies = login.headers.getSetCookie?.() ?? [login.headers.get('set-cookie') ?? '']
    const sessionCookie = cookies
      .map(cookie => cookie.split(';')[0])
      .find(cookie => cookie.startsWith('nuxt-auth-session='))
    expect(sessionCookie).toBeTruthy()

    const deleted = await nuxtFetch(`/api/admin/persons/${personId}/face`, {
      method: 'DELETE',
      headers: { cookie: sessionCookie! },
    })
    expect(deleted.status).toBe(200)
    const deletedBody = await deleted.json() as any
    expect(deletedBody.deleted).toBe(true)
    expect(deletedBody.already).toBe(false)

    const row = db.prepare('select status, deleted_at from face_subjects where person_id = ?').get(personId) as any
    expect(row.status).toBe('deleted')
    expect(row.deleted_at).toBeTruthy()

    // 删除后控制面不再给该人员签核验票据
    const body = JSON.stringify({ personUid: 'FACE-1' })
    const challenge = await post('/api/device/face/verify-challenge', body, authHeaders('/api/device/face/verify-challenge', body))
    expect(challenge.status).toBe(404)
    expect(challenge.data.data.code).toBe('face_not_enrolled')

    // 重复删除是幂等的
    const again = await nuxtFetch(`/api/admin/persons/${personId}/face`, {
      method: 'DELETE',
      headers: { cookie: sessionCookie! },
    })
    expect(again.status).toBe(200)
    expect((await again.json() as any).already).toBe(true)
  })
})
