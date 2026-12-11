import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import { createFaceApp } from '../../face-service/src/app'
import { loadConfig } from '../../face-service/src/config'
import { FaceStore } from '../../face-service/src/db'
import type { AnalyzeResult, FaceProvider } from '../../face-service/src/provider'
import type { FaceFrameMode, FaceIrMode, FaceSecurityLevel } from '../../shared/face-protocol'
import {
  FACE_NIL_SUBJECT,
  generateFaceKeyPair,
  issueFaceAdminRequest,
  issueFaceTicket,
  loadFacePrivateKey,
  loadFacePublicKey,
  verifyFaceResult,
} from '../../shared/face-protocol'

const port = 3198
const baseUrl = `http://127.0.0.1:${port}`
const dbPath = resolve('data/e2e-face-service.db')
const inprocDbPath = resolve('data/e2e-face-service-inproc.db')
const noIrDbPath = resolve('data/e2e-face-service-no-ir.db')

const control = generateFaceKeyPair()
const face = generateFaceKeyPair()
const controlPrivate = loadFacePrivateKey(control.privateKey)
const resultPublic = loadFacePublicKey(face.publicKey)

const subjectId = '22222222-2222-4222-8222-222222222222'
const subjectIdB = '44444444-4444-4444-8444-444444444444'
const subjectIdIr = '55555555-5555-4555-8555-555555555555'
const subjectIdNoIr = '66666666-6666-4666-8666-666666666666'
const image = Buffer.from('MOCKFACE:face-service-e2e\n' + 'x'.repeat(200)).toString('base64')
const imageB = Buffer.from('MOCKFACE:face-service-e2e-b\n' + 'y'.repeat(200)).toString('base64')
const irImage = Buffer.from('IR-FRAME-real-person\n' + 'i'.repeat(200)).toString('base64')
const irRejectImage = Buffer.from('IRFAIL-spoof-frame\n' + 's'.repeat(200)).toString('base64')

let child: ChildProcess | null = null
let childLog = ''

// 本地 IR 活体桩：真正走 HTTP，验证 face-service 的请求体/鉴权/错误映射。
// 按 IR 图内容决定结论：含 IRFAIL 判攻击，其余判真人；irFailure=true 模拟 provider 宕机。
let irServer: ReturnType<typeof createServer> | null = null
let irBaseUrl = ''
let irCalls = 0
let irLastAuth = ''
let irFailure = false

function irVerdict(irBase64: unknown) {
  const raw = typeof irBase64 === 'string'
    ? Buffer.from(irBase64, 'base64').toString('utf8')
    : ''
  if (raw.includes('IRFAIL')) {
    return { passed: false, score: 0.08, reason: 'spoof_frame', provider: 'stub-ir-v1' }
  }
  return { passed: true, score: 0.95, reason: 'real_face', provider: 'stub-ir-v1' }
}

// 进程内再起一个 app，用脚本化 provider 覆盖真实引擎才会出现的 quality/model 场景；
// 它和外层 spawn 的 mock 服务共用同一套协议与密钥。
let inprocServer: ReturnType<typeof createServer> | null = null
let inprocStore: FaceStore | null = null
let inprocBase = ''
let inprocOverrides: Partial<AnalyzeResult> = {}

// 第二个进程内 app：完全不配置 IR provider，用于验证 required 时 fail-closed（503），
// optional 时 irSkipped=true（不是 mock 通过）。
let noIrServer: ReturnType<typeof createServer> | null = null
let noIrStore: FaceStore | null = null
let noIrBase = ''

// 第三个进程内 app：burst provider 按图片内容返回不同 embedding，用于验证多帧模板/共识。
// 同一张图重复 N 帧得到同一个向量；含 OTHER 的帧返回正交向量，模拟“换人/低分”。
const burstDbPath = resolve('data/e2e-face-service-burst.db')
let burstServer: ReturnType<typeof createServer> | null = null
let burstStore: FaceStore | null = null
let burstBase = ''

function axisEmbedding(axis: number, dim = 128): number[] {
  const vector = new Array<number>(dim).fill(0)
  vector[axis] = 1
  return vector
}

const burstProvider: FaceProvider = {
  name: 'burst-scripted',
  async analyze(input) {
    const text = input.image.toString('utf8')
    if (text.includes('NOLIVE')) {
      return {
        embedding: axisEmbedding(0),
        liveness: { passed: false, score: 0.01 },
        model: 'burst-model',
        dim: 128,
        quality: { passed: true, score: 0.9 },
      }
    }
    const axis = text.includes('OTHER') ? 1 : 0
    return {
      embedding: axisEmbedding(axis),
      liveness: { passed: true, score: 0.99 },
      model: 'burst-model',
      dim: 128,
      quality: { passed: true, score: 0.9 },
    }
  },
}

function burstFrame(tag: string) {
  return Buffer.from(`BURSTFACE:${tag}\n` + 'b'.repeat(180)).toString('base64')
}

const burstSame = burstFrame('same-person')
const burstOther = burstFrame('OTHER-person')
const burstFrames = (count: number, tag = 'same-person') =>
  Array.from({ length: count }, (_, index) => burstFrame(`${tag}-${index}`))

function scriptedAnalysis(): AnalyzeResult {
  const dim = inprocOverrides.dim ?? 128
  return {
    embedding: Array.from({ length: dim }, (_, index) => (index === 0 ? 1 : 0)),
    liveness: { passed: true, score: 0.99 },
    model: 'seetaface6-resnet50',
    dim,
    ...inprocOverrides,
  }
}

const scriptedProvider: FaceProvider = {
  name: 'scripted',
  async analyze() {
    return scriptedAnalysis()
  },
}

function lastAuditOutcome() {
  const row = inprocStore!.db
    .prepare('SELECT outcome FROM audit_events ORDER BY id DESC LIMIT 1')
    .get() as { outcome: string } | undefined
  return row?.outcome
}

function lastAuditMeta(store: FaceStore = inprocStore!) {
  const row = store.db
    .prepare('SELECT meta FROM audit_events ORDER BY id DESC LIMIT 1')
    .get() as { meta: string | null } | undefined
  return row?.meta ? JSON.parse(row.meta) as Record<string, any> : null
}

function ticket(
  purpose: 'enroll' | 'verify' | 'identify',
  overrides: {
    iat?: number
    exp?: number
    sub?: string
    group?: string
    level?: FaceSecurityLevel
    irMode?: FaceIrMode
    frameMode?: FaceFrameMode
    minFrames?: number
    minConsistent?: number
  } = {},
) {
  const now = Math.floor(Date.now() / 1000)
  return issueFaceTicket({
    sub: overrides.sub ?? (purpose === 'identify' ? FACE_NIL_SUBJECT : subjectId),
    jti: randomBytes(18).toString('base64url'),
    challenge: randomBytes(18).toString('base64url'),
    purpose,
    dev: 'dev_e2e_face',
    group: overrides.group ?? 'e2e-group',
    nonce: randomBytes(24).toString('base64url'),
    ...(overrides.level ? { level: overrides.level } : {}),
    ...(overrides.irMode ? { irMode: overrides.irMode } : {}),
    ...(overrides.frameMode ? { frameMode: overrides.frameMode } : {}),
    ...(overrides.minFrames !== undefined ? { minFrames: overrides.minFrames } : {}),
    ...(overrides.minConsistent !== undefined ? { minConsistent: overrides.minConsistent } : {}),
    iat: overrides.iat ?? now,
    exp: overrides.exp ?? now + 60,
  }, controlPrivate, 'e2e-ticket')
}

async function call(path: string, token: string, body: unknown, base = baseUrl) {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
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

async function waitForHealth() {
  for (let i = 0; i < 100; i++) {
    try {
      const response = await fetch(`${baseUrl}/health`)
      if (response.ok) return
    } catch {
      // 还没起来
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`face service 未启动：\n${childLog}`)
}

beforeAll(async () => {
  for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true })

  child = spawn(process.execPath, ['face-service/src/server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      FACE_HOST: '127.0.0.1',
      FACE_PORT: String(port),
      FACE_DB_PATH: dbPath,
      FACE_PROVIDER: 'mock',
      FACE_TICKET_PUBLIC_KEY: control.publicKey,
      FACE_TICKET_KID: 'e2e-ticket',
      FACE_RESULT_PRIVATE_KEY: face.privateKey,
      FACE_RESULT_KID: 'e2e-result',
      FACE_MASTER_KEY: randomBytes(32).toString('base64url'),
      FACE_IDENTIFY_ENABLED: 'true',
      FACE_IDENTIFY_THRESHOLD: '0.5',
      FACE_LIVENESS_REQUIRED: 'true',
      FACE_RATE_LIMIT_PER_MIN: '1000',
      FACE_RATE_LIMIT_PER_IP_PER_MIN: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  child.stdout?.on('data', (chunk) => { childLog += chunk.toString() })
  child.stderr?.on('data', (chunk) => { childLog += chunk.toString() })

  await waitForHealth()

  // --- IR 活体桩：真 HTTP，按 IR 图内容给结论；不改 face-service 代码走 mock ---
  irServer = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      irCalls += 1
      irLastAuth = String(req.headers.authorization ?? '')
      let parsed: any = null
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        parsed = null
      }
      if (irFailure) {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'unavailable', message: 'ir down' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(irVerdict(parsed?.ir)))
    })
  })
  await new Promise<void>(resolve => irServer!.listen(0, '127.0.0.1', resolve))
  irBaseUrl = `http://127.0.0.1:${(irServer.address() as AddressInfo).port}`

  for (const suffix of ['', '-wal', '-shm']) rmSync(inprocDbPath + suffix, { force: true })
  const inprocConfig = loadConfig({
    FACE_PROVIDER: 'mock',
    FACE_TICKET_PUBLIC_KEY: control.publicKey,
    FACE_TICKET_KID: 'e2e-ticket',
    FACE_RESULT_PRIVATE_KEY: face.privateKey,
    FACE_RESULT_KID: 'e2e-result',
    FACE_MASTER_KEY: randomBytes(32).toString('base64url'),
    FACE_IDENTIFY_ENABLED: 'true',
    FACE_IDENTIFY_THRESHOLD: '0.5',
    FACE_LIVENESS_REQUIRED: 'true',
    FACE_RATE_LIMIT_PER_MIN: '1000',
    FACE_RATE_LIMIT_PER_IP_PER_MIN: '1000',
    FACE_IR_LIVENESS_URL: irBaseUrl,
    FACE_IR_LIVENESS_TOKEN: 'ir-e2e-token',
    FACE_IR_LIVENESS_TIMEOUT_MS: '2000',
  })

  inprocStore = new FaceStore(inprocDbPath)
  inprocServer = createServer(createFaceApp({
    config: inprocConfig,
    store: inprocStore,
    provider: scriptedProvider,
  }))
  await new Promise<void>(resolve => inprocServer!.listen(0, '127.0.0.1', resolve))
  inprocBase = `http://127.0.0.1:${(inprocServer.address() as AddressInfo).port}`

  // --- 未配置 IR provider 的 app：验证“未配置”不是 mock ---
  for (const suffix of ['', '-wal', '-shm']) rmSync(noIrDbPath + suffix, { force: true })
  const noIrConfig = loadConfig({
    FACE_PROVIDER: 'mock',
    FACE_TICKET_PUBLIC_KEY: control.publicKey,
    FACE_TICKET_KID: 'e2e-ticket',
    FACE_RESULT_PRIVATE_KEY: face.privateKey,
    FACE_RESULT_KID: 'e2e-result',
    FACE_MASTER_KEY: randomBytes(32).toString('base64url'),
    FACE_IDENTIFY_ENABLED: 'true',
    FACE_IDENTIFY_THRESHOLD: '0.5',
    FACE_LIVENESS_REQUIRED: 'true',
    FACE_RATE_LIMIT_PER_MIN: '1000',
    FACE_RATE_LIMIT_PER_IP_PER_MIN: '1000',
  })

  expect(noIrConfig.irLivenessUrl).toBeNull()
  noIrStore = new FaceStore(noIrDbPath)
  noIrServer = createServer(createFaceApp({
    config: noIrConfig,
    store: noIrStore,
    provider: scriptedProvider,
  }))
  await new Promise<void>(resolve => noIrServer!.listen(0, '127.0.0.1', resolve))
  noIrBase = `http://127.0.0.1:${(noIrServer.address() as AddressInfo).port}`

  // --- 多帧 burst app：默认阈值 6/4/0.08，provider 按帧内容给不同向量 ---
  for (const suffix of ['', '-wal', '-shm']) rmSync(burstDbPath + suffix, { force: true })
  const burstConfig = loadConfig({
    FACE_PROVIDER: 'mock',
    FACE_TICKET_PUBLIC_KEY: control.publicKey,
    FACE_TICKET_KID: 'e2e-ticket',
    FACE_RESULT_PRIVATE_KEY: face.privateKey,
    FACE_RESULT_KID: 'e2e-result',
    FACE_MASTER_KEY: randomBytes(32).toString('base64url'),
    FACE_IDENTIFY_ENABLED: 'true',
    FACE_IDENTIFY_THRESHOLD: '0.5',
    FACE_LIVENESS_REQUIRED: 'true',
    FACE_RATE_LIMIT_PER_MIN: '1000',
    FACE_RATE_LIMIT_PER_IP_PER_MIN: '1000',
  })
  expect(burstConfig.burstMaxFrames).toBe(12)
  expect(burstConfig.burstMinFrames).toBe(6)
  expect(burstConfig.burstMinConsistent).toBe(4)
  expect(burstConfig.burstMaxScoreStd).toBeCloseTo(0.08, 5)

  burstStore = new FaceStore(burstDbPath)
  burstServer = createServer(createFaceApp({
    config: burstConfig,
    store: burstStore,
    provider: burstProvider,
  }))
  await new Promise<void>(resolve => burstServer!.listen(0, '127.0.0.1', resolve))
  burstBase = `http://127.0.0.1:${(burstServer.address() as AddressInfo).port}`
})

afterAll(async () => {
  child?.kill('SIGTERM')
  for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true })

  if (inprocServer) {
    await new Promise<void>(resolve => inprocServer!.close(() => resolve()))
  }
  inprocStore?.close()
  for (const suffix of ['', '-wal', '-shm']) rmSync(inprocDbPath + suffix, { force: true })

  if (noIrServer) {
    await new Promise<void>(resolve => noIrServer!.close(() => resolve()))
  }
  noIrStore?.close()
  for (const suffix of ['', '-wal', '-shm']) rmSync(noIrDbPath + suffix, { force: true })

  if (burstServer) {
    await new Promise<void>(resolve => burstServer!.close(() => resolve()))
  }
  burstStore?.close()
  for (const suffix of ['', '-wal', '-shm']) rmSync(burstDbPath + suffix, { force: true })

  if (irServer) {
    irServer.closeAllConnections()
    await new Promise<void>(resolve => irServer!.close(() => resolve()))
  }
})

describe('face service e2e', () => {
  it('enrolls, verifies, and returns the cached receipt on same-image replay', async () => {
    const enroll = ticket('enroll')
    const enrolled = await call('/v1/enroll', enroll, { image })
    expect(enrolled.status).toBe(201)

    const enrollReceipt = verifyFaceResult(enrolled.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(enrollReceipt.outcome).toBe('enrolled')
    expect(enrollReceipt.templateVersion).toBeGreaterThan(0)

    // 同票同图：返回同一份 201 回执，不重复登记
    const enrollReplay = await call('/v1/enroll', enroll, { image })
    expect(enrollReplay.status).toBe(201)
    expect(enrollReplay.data.receipt).toBe(enrolled.data.receipt)

    const verifyToken = ticket('verify')
    const verified = await call('/v1/verify', verifyToken, { image })
    expect(verified.status).toBe(200)
    const verifyReceipt = verifyFaceResult(verified.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(verifyReceipt.outcome).toBe('match')
    expect('score' in verifyReceipt).toBe(false)

    // 同票同图重传：直接拿缓存回执，幂等
    const replay = await call('/v1/verify', verifyToken, { image })
    expect(replay.status).toBe(200)
    expect(replay.data.receipt).toBe(verified.data.receipt)

    // 同票换图才算重放
    const other = Buffer.from('MOCKFACE:replay-other\n' + 'q'.repeat(200)).toString('base64')
    const conflict = await call('/v1/verify', verifyToken, { image: other })
    expect(conflict.status).toBe(409)
    expect(conflict.data.error.code).toBe('ticket_reused')
  })

  it('returns no_match for a different face', async () => {
    const token = ticket('verify')
    const other = Buffer.from('MOCKFACE:someone-else\n' + 'y'.repeat(200)).toString('base64')
    const response = await call('/v1/verify', token, { image: other })
    expect(response.status).toBe(200)

    const receipt = verifyFaceResult(response.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('no_match')
  })

  it('returns no_match when liveness fails', async () => {
    const token = ticket('verify')
    const noLiveness = Buffer.from('NOLIVE' + 'z'.repeat(300)).toString('base64')
    const response = await call('/v1/verify', token, { image: noLiveness })
    expect(response.status).toBe(200)

    const receipt = verifyFaceResult(response.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('no_match')
    expect(receipt.liveness).toBe(false)
  })

  it('rejects expired and tampered tickets', async () => {
    const now = Math.floor(Date.now() / 1000)
    const expired = ticket('verify', { iat: now - 120, exp: now - 60 })
    const expiredResponse = await call('/v1/verify', expired, { image })
    expect(expiredResponse.status).toBe(401)

    const tampered = `${expired.slice(0, -2)}AA`
    const tamperedResponse = await call('/v1/verify', tampered, { image })
    expect(tamperedResponse.status).toBe(401)
  })

  it('identifies within a group and enforces group isolation', async () => {
    const identify = await call('/v1/identify', ticket('identify', { group: 'e2e-group' }), { image })
    expect(identify.status).toBe(200)

    const receipt = verifyFaceResult(identify.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('identified')
    expect(receipt.matches?.[0]?.sub).toBe(subjectId)

    const unknown = await call('/v1/identify', ticket('identify', { group: 'e2e-group' }), {
      image: Buffer.from('MOCKFACE:unknown-person\n' + 'z'.repeat(200)).toString('base64'),
    })
    expect(unknown.status).toBe(200)
    expect(verifyFaceResult(unknown.data.receipt, resultPublic, { kid: 'e2e-result' }).outcome).toBe('no_match')

    // 另一个人登记到 other-group；在 e2e-group 里不能搜到他
    const enrollB = await call('/v1/enroll', ticket('enroll', { sub: subjectIdB, group: 'other-group' }), { image: imageB })
    expect(enrollB.status).toBe(201)

    const isolated = await call('/v1/identify', ticket('identify', { group: 'e2e-group' }), { image: imageB })
    expect(verifyFaceResult(isolated.data.receipt, resultPublic, { kid: 'e2e-result' }).outcome).toBe('no_match')

    const found = await call('/v1/identify', ticket('identify', { group: 'other-group' }), { image: imageB })
    const foundReceipt = verifyFaceResult(found.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(foundReceipt.outcome).toBe('identified')
    expect(foundReceipt.matches?.[0]?.sub).toBe(subjectIdB)
  })

  it('deletes a template and refuses further verification', async () => {
    const now = Math.floor(Date.now() / 1000)
    const admin = issueFaceAdminRequest({
      sub: subjectId,
      jti: randomBytes(18).toString('base64url'),
      purpose: 'admin_delete',
      iat: now,
      exp: now + 60,
    }, controlPrivate, 'e2e-ticket')

    const deleted = await call('/v1/admin/delete', admin, {})
    expect(deleted.status).toBe(200)
    expect(deleted.data.deleted).toBe(true)

    const verifyToken = ticket('verify')
    const response = await call('/v1/verify', verifyToken, { image })
    expect(response.status).toBe(409)
    expect(response.data.error.code).toBe('subject_not_enrolled')
  })
})

describe('face service fail-loud engine compatibility (in-process)', () => {
  it('enrolls a template with the scripted engine', async () => {
    const response = await call('/v1/enroll', ticket('enroll', { group: 'inproc-group' }), { image }, inprocBase)
    expect(response.status).toBe(201)
    expect(verifyFaceResult(response.data.receipt, resultPublic, { kid: 'e2e-result' }).outcome).toBe('enrolled')
  })

  it('returns 503 engine_model_mismatch when the engine model changed', async () => {
    inprocOverrides = { model: 'seetaface6-mobilefacenet' }

    const response = await call('/v1/verify', ticket('verify'), { image }, inprocBase)

    expect(response.status).toBe(503)
    expect(response.data.error.code).toBe('engine_model_mismatch')
    expect(lastAuditOutcome()).toBe('engine_model_mismatch')
  })

  it('returns 503 engine_model_mismatch when the embedding dim changed', async () => {
    inprocOverrides = { dim: 256 }

    const response = await call('/v1/verify', ticket('verify'), { image }, inprocBase)

    expect(response.status).toBe(503)
    expect(response.data.error.code).toBe('engine_model_mismatch')
  })

  it('returns 422 quality_failed when the engine rejects image quality', async () => {
    inprocOverrides = { quality: { passed: false, score: 0.12 } }

    const response = await call('/v1/verify', ticket('verify'), { image }, inprocBase)

    expect(response.status).toBe(422)
    expect(response.data.error.code).toBe('quality_failed')
    expect(lastAuditOutcome()).toBe('quality_failed')
  })

  it('fails 1:N loudly when the group holds templates from another model', async () => {
    inprocOverrides = { model: 'seetaface6-mobilefacenet' }

    const response = await call('/v1/identify', ticket('identify', { group: 'inproc-group' }), { image }, inprocBase)

    expect(response.status).toBe(503)
    expect(response.data.error.code).toBe('engine_model_mismatch')
    expect(lastAuditOutcome()).toBe('engine_model_mismatch')
  })

  it('still verifies normally when model and dim match', async () => {
    inprocOverrides = {}

    const response = await call('/v1/verify', ticket('verify'), { image }, inprocBase)

    expect(response.status).toBe(200)
    expect(verifyFaceResult(response.data.receipt, resultPublic, { kid: 'e2e-result' }).outcome).toBe('match')
  })
})

describe('face service IR liveness (L2)', () => {
  beforeAll(async () => {
    inprocOverrides = {}

    // 预置被验证人：inproc（配了 IR provider）用 L2/required 登记；无 IR app 用 L1/off 登记。
    const enrolled = await call('/v1/enroll', ticket('enroll', {
      sub: subjectIdIr,
      group: 'ir-group',
      level: 'L2',
      irMode: 'required',
    }), { image, irImage }, inprocBase)
    expect(enrolled.status).toBe(201)

    const enrolledNoIr = await call('/v1/enroll', ticket('enroll', {
      sub: subjectIdNoIr,
      group: 'no-ir-group',
    }), { image }, noIrBase)
    expect(enrolledNoIr.status).toBe(201)
  })

  beforeEach(() => {
    irCalls = 0
    irLastAuth = ''
    irFailure = false
  })

  it('signs level/irMode/irLiveness for L2 required enroll and verify', async () => {
    const enroll = await call('/v1/enroll', ticket('enroll', {
      sub: subjectIdIr,
      group: 'ir-group',
      level: 'L2',
      irMode: 'required',
    }), { image, irImage }, inprocBase)
    expect(enroll.status).toBe(201)

    const enrollReceipt = verifyFaceResult(enroll.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(enrollReceipt.level).toBe('L2')
    expect(enrollReceipt.irMode).toBe('required')
    expect(enrollReceipt.irLiveness).toBe(true)
    expect(enrollReceipt.irSkipped).toBe(false)

    const verify = await call('/v1/verify', ticket('verify', {
      sub: subjectIdIr,
      group: 'ir-group',
      level: 'L2',
      irMode: 'required',
    }), { image, irImage }, inprocBase)
    expect(verify.status).toBe(200)

    const verifyReceipt = verifyFaceResult(verify.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(verifyReceipt.outcome).toBe('match')
    expect(verifyReceipt.liveness).toBe(true)
    expect(verifyReceipt.irLiveness).toBe(true)
    expect(verifyReceipt.irSkipped).toBe(false)

    expect(irCalls).toBeGreaterThan(0)
    expect(irLastAuth).toBe('Bearer ir-e2e-token')

    // 审计只记录 IR 结论/分数/原因，不存 RGB/IR 图（也不存 base64）
    const meta = lastAuditMeta()
    expect(meta?.irMode).toBe('required')
    expect(meta?.irLiveness).toBe(true)
    expect(meta?.irSkipped).toBe(false)
    expect(meta?.irScore).toBeCloseTo(0.95, 3)
    const raw = JSON.stringify(meta)
    expect(raw).not.toContain(image)
    expect(raw).not.toContain(irImage)
  })

  it('rejects required IR when irImage is missing', async () => {
    const verify = await call('/v1/verify', ticket('verify', {
      sub: subjectIdIr,
      group: 'ir-group',
      level: 'L2',
      irMode: 'required',
    }), { image }, inprocBase)
    expect(verify.status).toBe(400)
    expect(verify.data.error.code).toBe('ir_required')

    const enroll = await call('/v1/enroll', ticket('enroll', {
      sub: subjectIdIr,
      group: 'ir-group',
      level: 'L2',
      irMode: 'required',
    }), { image }, inprocBase)
    expect(enroll.status).toBe(400)
    expect(enroll.data.error.code).toBe('ir_required')
  })

  it('fails 503 when required IR has no configured provider (no mock pass)', async () => {
    const verify = await call('/v1/verify', ticket('verify', {
      sub: subjectIdNoIr,
      group: 'no-ir-group',
      level: 'L2',
      irMode: 'required',
    }), { image, irImage }, noIrBase)

    expect(verify.status).toBe(503)
    expect(verify.data.error.code).toBe('ir_liveness_unavailable')
  })

  it('rejects enroll with 422 and signs verify no_match when IR liveness fails', async () => {
    const enroll = await call('/v1/enroll', ticket('enroll', {
      sub: subjectIdIr,
      group: 'ir-group',
      level: 'L2',
      irMode: 'required',
    }), { image, irImage: irRejectImage }, inprocBase)
    expect(enroll.status).toBe(422)
    expect(enroll.data.error.code).toBe('liveness_failed')
    expect(lastAuditOutcome()).toBe('liveness_failed')

    const verify = await call('/v1/verify', ticket('verify', {
      sub: subjectIdIr,
      group: 'ir-group',
      level: 'L2',
      irMode: 'required',
    }), { image, irImage: irRejectImage }, inprocBase)
    expect(verify.status).toBe(200)

    const receipt = verifyFaceResult(verify.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('no_match')
    expect(receipt.liveness).toBe(true)
    expect(receipt.irLiveness).toBe(false)
    expect(receipt.irSkipped).toBe(false)
  })

  it('fails 503 when required IR provider is unavailable', async () => {
    irFailure = true

    const verify = await call('/v1/verify', ticket('verify', {
      sub: subjectIdIr,
      group: 'ir-group',
      level: 'L2',
      irMode: 'required',
    }), { image, irImage }, inprocBase)

    expect(verify.status).toBe(503)
    expect(verify.data.error.code).toBe('ir_liveness_unavailable')
  })

  it('accepts optional IR when it passes', async () => {
    const verify = await call('/v1/verify', ticket('verify', {
      sub: subjectIdIr,
      group: 'ir-group',
      level: 'L2',
      irMode: 'optional',
    }), { image, irImage }, inprocBase)
    expect(verify.status).toBe(200)

    const receipt = verifyFaceResult(verify.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('match')
    expect(receipt.irLiveness).toBe(true)
    expect(receipt.irSkipped).toBe(false)
  })

  it('marks irSkipped when optional IR image is missing', async () => {
    const verify = await call('/v1/verify', ticket('verify', {
      sub: subjectIdIr,
      group: 'ir-group',
      level: 'L2',
      irMode: 'optional',
    }), { image }, inprocBase)
    expect(verify.status).toBe(200)

    const receipt = verifyFaceResult(verify.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('match')
    expect(receipt.irLiveness).toBe(false)
    expect(receipt.irSkipped).toBe(true)
  })

  it('marks irSkipped when optional IR has no configured provider', async () => {
    const verify = await call('/v1/verify', ticket('verify', {
      sub: subjectIdNoIr,
      group: 'no-ir-group',
      level: 'L2',
      irMode: 'optional',
    }), { image, irImage }, noIrBase)
    expect(verify.status).toBe(200)

    const receipt = verifyFaceResult(verify.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('match')
    expect(receipt.irLiveness).toBe(false)
    expect(receipt.irSkipped).toBe(true)
  })

  it('marks irSkipped when optional IR provider is unavailable', async () => {
    irFailure = true

    const verify = await call('/v1/verify', ticket('verify', {
      sub: subjectIdIr,
      group: 'ir-group',
      level: 'L2',
      irMode: 'optional',
    }), { image, irImage }, inprocBase)
    expect(verify.status).toBe(200)

    const receipt = verifyFaceResult(verify.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('match')
    expect(receipt.irSkipped).toBe(true)

    const meta = lastAuditMeta()
    expect(meta?.irSkipped).toBe(true)
    expect(meta?.irReason).toBe('ir_unavailable')
  })

  it('treats an explicit optional IR rejection as a failure', async () => {
    const verify = await call('/v1/verify', ticket('verify', {
      sub: subjectIdIr,
      group: 'ir-group',
      level: 'L2',
      irMode: 'optional',
    }), { image, irImage: irRejectImage }, inprocBase)
    expect(verify.status).toBe(200)

    const receipt = verifyFaceResult(verify.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('no_match')
    expect(receipt.irLiveness).toBe(false)
    expect(receipt.irSkipped).toBe(false)
  })

  it('ignores irImage entirely when irMode=off', async () => {
    const verify = await call('/v1/verify', ticket('verify', {
      sub: subjectIdIr,
      group: 'ir-group',
      level: 'L2',
      irMode: 'off',
    }), { image, irImage: 'definitely-not-an-image' }, inprocBase)
    expect(verify.status).toBe(200)

    const receipt = verifyFaceResult(verify.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('match')
    expect(receipt.irMode).toBe('off')
    expect(receipt.irLiveness).toBeUndefined()
    expect(receipt.irSkipped).toBeUndefined()
    expect(irCalls).toBe(0)
  })

  it('rejects 1:N identify for an L2 ticket even if the control plane would not issue it', async () => {
    const identify = await call('/v1/identify', ticket('identify', {
      level: 'L2',
      irMode: 'off',
      group: 'inproc-group',
    }), { image }, inprocBase)

    expect(identify.status).toBe(403)
    expect(identify.data.error.code).toBe('l2_identify_disabled')
    expect(lastAuditOutcome()).toBe('l2_identify_disabled')
  })
})

describe('face service multi-frame burst/consensus', () => {
  const burstSubject = '77777777-7777-4777-8777-777777777777'
  const burstReuseSubject = '88888888-8888-4888-8888-888888888888'
  const burstGroup = 'burst-group'
  const burstReuseGroup = 'burst-reuse-group'

  beforeAll(async () => {
    // required 6 帧登记：回执必须带帧统计与 consensus。
    const enrolled = await call('/v1/enroll', ticket('enroll', {
      sub: burstSubject,
      group: burstGroup,
      frameMode: 'required',
    }), { images: burstFrames(6) }, burstBase)
    expect(enrolled.status).toBe(201)

    const receipt = verifyFaceResult(enrolled.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('enrolled')
    expect(receipt.frameCount).toBe(6)
    expect(receipt.consistentFrames).toBe(6)
    expect(receipt.consensus).toBe(true)
  })

  it('rejects multi-frame on off mode, duplicate frames, and mixed-identity enroll', async () => {
    const offTicket = ticket('verify', { sub: burstSubject, group: burstGroup, frameMode: 'off' })
    const off = await call('/v1/verify', offTicket, { images: burstFrames(2) }, burstBase)
    expect(off.status).toBe(400)
    expect(off.data.error.code).toBe('multi_frame_not_allowed')

    const dupTicket = ticket('verify', { sub: burstSubject, group: burstGroup, frameMode: 'optional' })
    const dup = await call('/v1/verify', dupTicket, { images: [burstSame, burstSame] }, burstBase)
    expect(dup.status).toBe(400)
    expect(dup.data.error.code).toBe('duplicate_frames')

    const mixSubject = '99999999-9999-4999-8999-999999999999'
    const mixTicket = ticket('enroll', { sub: mixSubject, group: burstGroup, frameMode: 'required' })
    const mixed = await call('/v1/enroll', mixTicket, {
      images: [
        burstFrame('same-person-0'), burstFrame('same-person-1'), burstFrame('same-person-2'),
        burstFrame('OTHER-person-0'), burstFrame('OTHER-person-1'), burstFrame('OTHER-person-2'),
      ],
    }, burstBase)
    expect(mixed.status).toBe(422)
    expect(mixed.data.error.code).toBe('inconsistent_frames')
  })

  it('verifies a 6-frame burst of the same face', async () => {
    const response = await call('/v1/verify', ticket('verify', {
      sub: burstSubject,
      group: burstGroup,
      frameMode: 'required',
    }), { images: burstFrames(6) }, burstBase)
    expect(response.status).toBe(200)

    const receipt = verifyFaceResult(response.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('match')
    expect(receipt.frameCount).toBe(6)
    expect(receipt.consistentFrames).toBe(6)
    expect(receipt.consensus).toBe(true)
  })

  it('rejects required bursts with too few frames before consuming the ticket', async () => {
    const reuseTicket = ticket('enroll', {
      sub: burstReuseSubject,
      group: burstReuseGroup,
      frameMode: 'required',
    })

    const tooFew = await call('/v1/enroll', reuseTicket, { images: burstFrames(1) }, burstBase)
    expect(tooFew.status).toBe(400)
    expect(tooFew.data.error.code).toBe('insufficient_frames')

    // 票据没有在 400 时被消费：同一张票补足 6 帧后仍可登记成功。
    const retry = await call('/v1/enroll', reuseTicket, { images: burstFrames(6) }, burstBase)
    expect(retry.status).toBe(201)

    const receipt = verifyFaceResult(retry.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('enrolled')
    expect(receipt.frameCount).toBe(6)
    expect(receipt.consensus).toBe(true)
  })

  it('returns no_match when two of six frames are a different person', async () => {
    const mixed = [
      burstFrame('same-person-0'), burstFrame('same-person-1'),
      burstFrame('same-person-2'), burstFrame('same-person-3'),
      burstFrame('OTHER-person-0'), burstFrame('OTHER-person-1'),
    ]

    const response = await call('/v1/verify', ticket('verify', {
      sub: burstSubject,
      group: burstGroup,
      frameMode: 'required',
    }), { images: mixed }, burstBase)
    expect(response.status).toBe(200)

    const receipt = verifyFaceResult(response.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('no_match')
    expect(receipt.frameCount).toBe(6)
    expect(receipt.consistentFrames).toBe(4)
    expect(receipt.consensus).toBe(false)
  })

  it('keeps optional single-frame verify and legacy image working', async () => {
    const optional = await call('/v1/verify', ticket('verify', {
      sub: burstSubject,
      group: burstGroup,
      frameMode: 'optional',
    }), { image: burstSame }, burstBase)
    expect(optional.status).toBe(200)

    const optionalReceipt = verifyFaceResult(optional.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(optionalReceipt.outcome).toBe('match')
    expect(optionalReceipt.frameCount).toBe(1)
    expect(optionalReceipt.consistentFrames).toBe(1)
    expect(optionalReceipt.consensus).toBe(true)

    // 旧终端不带 frameMode，仍然按单帧旧行为放行。
    const legacy = await call('/v1/verify', ticket('verify', {
      sub: burstSubject,
      group: burstGroup,
    }), { image: burstSame }, burstBase)
    expect(legacy.status).toBe(200)
    expect(verifyFaceResult(legacy.data.receipt, resultPublic, { kid: 'e2e-result' }).outcome).toBe('match')

    // optional 多帧：一致帧达标时同样通过，并带上帧统计。
    const optionalBurst = await call('/v1/verify', ticket('verify', {
      sub: burstSubject,
      group: burstGroup,
      frameMode: 'optional',
    }), { images: burstFrames(6) }, burstBase)
    expect(optionalBurst.status).toBe(200)

    const optionalBurstReceipt = verifyFaceResult(optionalBurst.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(optionalBurstReceipt.outcome).toBe('match')
    expect(optionalBurstReceipt.frameCount).toBe(6)
    expect(optionalBurstReceipt.consistentFrames).toBe(6)
    expect(optionalBurstReceipt.consensus).toBe(true)
  })

  it('identifies with multi-frame consensus and reports frame claims', async () => {
    const response = await call('/v1/identify', ticket('identify', {
      group: burstGroup,
      frameMode: 'required',
    }), { images: burstFrames(6) }, burstBase)
    expect(response.status).toBe(200)

    const receipt = verifyFaceResult(response.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('identified')
    expect(receipt.matches?.[0]?.sub).toBe(burstSubject)
    expect(receipt.frameCount).toBe(6)
    expect(receipt.consistentFrames).toBe(6)
    expect(receipt.consensus).toBe(true)
  })

  it('returns 400 insufficient_frames for required identify with a single frame', async () => {
    const identifyTicket = ticket('identify', {
      group: burstGroup,
      frameMode: 'required',
    })

    const tooFew = await call('/v1/identify', identifyTicket, { images: burstFrames(1) }, burstBase)
    expect(tooFew.status).toBe(400)
    expect(tooFew.data.error.code).toBe('insufficient_frames')

    // 同一张票补足帧后仍可识别，证明 400 发生在消费票据之前。
    const retry = await call('/v1/identify', identifyTicket, { images: burstFrames(6) }, burstBase)
    expect(retry.status).toBe(200)
    expect(verifyFaceResult(retry.data.receipt, resultPublic, { kid: 'e2e-result' }).outcome).toBe('identified')
  })

  it('returns no_match for identify when burst frames disagree', async () => {
    const mixed = [
      burstFrame('same-person-0'), burstFrame('same-person-1'),
      burstFrame('same-person-2'), burstFrame('same-person-3'),
      burstFrame('OTHER-person-0'), burstFrame('OTHER-person-1'),
    ]

    const response = await call('/v1/identify', ticket('identify', {
      group: burstGroup,
      frameMode: 'required',
    }), { images: mixed }, burstBase)
    expect(response.status).toBe(200)

    const receipt = verifyFaceResult(response.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('no_match')
    expect(receipt.matches).toEqual([])
    expect(receipt.frameCount).toBe(6)
    expect(receipt.consistentFrames).toBe(4)
    expect(receipt.consensus).toBe(false)
  })
})
