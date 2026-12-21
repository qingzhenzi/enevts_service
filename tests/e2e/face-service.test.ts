import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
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
import type { FaceFrameMode, FaceSecurityLevel } from '../../shared/face-protocol'
import {
  FACE_NIL_SUBJECT,
  FACE_PROTOCOL_VERSION,
  FACE_TICKET_AUDIENCE,
  FACE_TICKET_ISSUER,
  generateFaceKeyPair,
  issueFaceAdminRequest,
  issueFaceTicket,
  loadFacePrivateKey,
  loadFacePublicKey,
  signJws,
  verifyFaceDeletionReceipt,
  verifyFaceResult,
} from '../../shared/face-protocol'

const port = 3198
const baseUrl = `http://127.0.0.1:${port}`
const dbPath = resolve('data/e2e-face-service.db')
const inprocDbPath = resolve('data/e2e-face-service-inproc.db')

const control = generateFaceKeyPair()
const face = generateFaceKeyPair()
const controlPrivate = loadFacePrivateKey(control.privateKey)
const resultPublic = loadFacePublicKey(face.publicKey)

const subjectId = '22222222-2222-4222-8222-222222222222'
const subjectIdB = '44444444-4444-4444-8444-444444444444'
const subjectIdL2 = '55555555-5555-4555-8555-555555555555'
const image = Buffer.from('MOCKFACE:face-service-e2e\n' + 'x'.repeat(200)).toString('base64')
const imageB = Buffer.from('MOCKFACE:face-service-e2e-b\n' + 'y'.repeat(200)).toString('base64')

let child: ChildProcess | null = null
let childLog = ''

// 进程内再起一个 app，用脚本化 provider 覆盖真实引擎才会出现的 quality/model 场景；
// 它和外层 spawn 的 mock 服务共用同一套协议与密钥。
let inprocServer: ReturnType<typeof createServer> | null = null
let inprocStore: FaceStore | null = null
let inprocBase = ''
let inprocOverrides: Partial<AnalyzeResult> = {}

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
  return { status: response.status, data, headers: response.headers }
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
  })

  inprocStore = new FaceStore(inprocDbPath)
  inprocServer = createServer(createFaceApp({
    config: inprocConfig,
    store: inprocStore,
    provider: scriptedProvider,
  }))
  await new Promise<void>(resolve => inprocServer!.listen(0, '127.0.0.1', resolve))
  inprocBase = `http://127.0.0.1:${(inprocServer.address() as AddressInfo).port}`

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

  if (burstServer) {
    await new Promise<void>(resolve => burstServer!.close(() => resolve()))
  }
  burstStore?.close()
  for (const suffix of ['', '-wal', '-shm']) rmSync(burstDbPath + suffix, { force: true })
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

  it('toggles the 1:N switch and whitelist at runtime via admin_config', async () => {
    const adminToken = (identify: { enabled: boolean, groups: string[] }) => {
      const now = Math.floor(Date.now() / 1000)
      return issueFaceAdminRequest({
        sub: 'config',
        jti: randomBytes(18).toString('base64url'),
        purpose: 'admin_config',
        identify,
        iat: now,
        exp: now + 60,
      }, controlPrivate, 'e2e-ticket')
    }

    const off = await call('/v1/admin/identify-config', adminToken({ enabled: false, groups: [] }), {})
    expect(off.status).toBe(200)
    expect(off.data.identifyEnabled).toBe(false)

    const disabled = await call('/v1/identify', ticket('identify', { group: 'e2e-group' }), { image })
    expect(disabled.status).toBe(403)
    expect(disabled.data.error.code).toBe('identify_disabled')

    const healthOff = await (await fetch(`${baseUrl}/health`)).json() as any
    expect(healthOff.identifyEnabled).toBe(false)

    const restricted = await call(
      '/v1/admin/identify-config',
      adminToken({ enabled: true, groups: ['other-group'] }),
      {},
    )
    expect(restricted.status).toBe(200)
    expect(restricted.data.identifyGroups).toEqual(['other-group'])

    const notAllowed = await call('/v1/identify', ticket('identify', { group: 'e2e-group' }), { image })
    expect(notAllowed.status).toBe(403)
    expect(notAllowed.data.error.code).toBe('identify_group_disabled')

    // 配置已持久化到人脸服务自己的库（重启后仍生效）
    const reader = new FaceStore(dbPath)
    expect(reader.getSetting('identify.enabled')).toBe('true')
    expect(reader.getSetting('identify.groups')).toBe(JSON.stringify(['other-group']))
    reader.close()

    // 恢复默认，避免影响后面的用例
    const restored = await call('/v1/admin/identify-config', adminToken({ enabled: true, groups: [] }), {})
    expect(restored.status).toBe(200)
    const allowed = await call('/v1/identify', ticket('identify', { group: 'e2e-group' }), { image })
    expect(allowed.status).toBe(200)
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

describe('face service L2-Basic (no IR)', () => {
  beforeAll(async () => {
    inprocOverrides = {}

    // 预置 L2 被验证人：登记后回执只带 level，不带任何 IR 字段。
    const enrolled = await call('/v1/enroll', ticket('enroll', {
      sub: subjectIdL2,
      group: 'l2-group',
      level: 'L2',
    }), { image }, inprocBase)
    expect(enrolled.status).toBe(201)
    expect(enrolled.data.receipt).toBeTruthy()
  })

  it('signs only level for L2 enroll and verify receipts', async () => {
    const verify = await call('/v1/verify', ticket('verify', {
      sub: subjectIdL2,
      group: 'l2-group',
      level: 'L2',
    }), { image }, inprocBase)
    expect(verify.status).toBe(200)

    const verifyReceipt = verifyFaceResult(verify.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(verifyReceipt.outcome).toBe('match')
    expect(verifyReceipt.liveness).toBe(true)
    expect(verifyReceipt.level).toBe('L2')

    // 审计只记录 level，不存图像（也不存 base64）
    const meta = lastAuditMeta()
    expect(meta?.level).toBe('L2')
    expect(JSON.stringify(meta)).not.toContain(image)
  })

  it('ignores a legacy irImage field in the body', async () => {
    // 旧终端可能还发 irImage：服务端不消费、也不回执 IR 字段，按普通 RGB 验证处理。
    const verify = await call('/v1/verify', ticket('verify', {
      sub: subjectIdL2,
      group: 'l2-group',
      level: 'L2',
    }), { image, irImage: 'definitely-not-an-image' }, inprocBase)
    expect(verify.status).toBe(200)
    const receipt = verifyFaceResult(verify.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('match')
  })

  it('rejects 1:N identify for an L2 ticket even if the control plane would not issue it', async () => {
    const identify = await call('/v1/identify', ticket('identify', {
      level: 'L2',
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

// §9 黑盒一致性清单中尚未被上面用例覆盖的条目（1–3、6–11、19、20）。
// 只通过 HTTP 与 JWS 交互：票据用 issueFaceTicket 之外的裸 signJws 伪造，以验证服务端的拒绝逻辑。
function payloadOf(token: string) {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as Record<string, unknown>
}

describe('face service §9 contract conformance (black-box)', () => {
  const contractSubject = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const contractDeleteSubject = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const contractGroup = 'contract-group'
  const deleteJti = randomBytes(18).toString('base64url')
  let enrollReceiptJws = ''
  let deleteToken = ''

  function forgedTicket(overrides: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000)
    return signJws({
      iss: FACE_TICKET_ISSUER,
      aud: FACE_TICKET_AUDIENCE,
      v: FACE_PROTOCOL_VERSION,
      sub: contractSubject,
      jti: randomBytes(18).toString('base64url'),
      challenge: randomBytes(18).toString('base64url'),
      purpose: 'verify',
      dev: 'dev_e2e_face',
      group: contractGroup,
      nonce: randomBytes(24).toString('base64url'),
      iat: now,
      exp: now + 60,
      ...overrides,
    }, controlPrivate, 'e2e-ticket')
  }

  function adminRequest(claims: Record<string, unknown>) {
    const now = Math.floor(Date.now() / 1000)
    return issueFaceAdminRequest({
      jti: randomBytes(18).toString('base64url'),
      iat: now,
      exp: now + 60,
      ...claims,
    } as Parameters<typeof issueFaceAdminRequest>[0], controlPrivate, 'e2e-ticket')
  }

  async function get(path: string, token: string) {
    const response = await fetch(`${baseUrl}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    })
    return { status: response.status, data: await response.json() as any }
  }

  async function identifyState() {
    const health = await (await fetch(`${baseUrl}/health`)).json() as any
    return { enabled: health.identifyEnabled, groups: health.identifyGroups }
  }

  beforeAll(async () => {
    const enrolled = await call(
      '/v1/enroll',
      ticket('enroll', { sub: contractSubject, group: contractGroup }),
      { image },
    )
    expect(enrolled.status).toBe(201)
    enrollReceiptJws = enrolled.data.receipt

    const other = await call(
      '/v1/enroll',
      ticket('enroll', { sub: contractDeleteSubject, group: contractGroup }),
      { image: imageB },
    )
    expect(other.status).toBe(201)

    deleteToken = adminRequest({
      sub: contractDeleteSubject,
      purpose: 'admin_delete',
      jti: deleteJti,
    })
  })

  it('control: a ticket built with the same signing helper is accepted', async () => {
    const response = await call('/v1/verify', forgedTicket(), { image })
    expect(response.status).toBe(200)
    expect(verifyFaceResult(response.data.receipt, resultPublic, { kid: 'e2e-result' }).outcome).toBe('match')
  })

  it('§9.1 rejects a ticket whose signature was altered', async () => {
    const token = forgedTicket()
    const at = token.length - 10
    const tampered = token.slice(0, at) + (token[at] === 'A' ? 'B' : 'A') + token.slice(at + 1)
    const response = await call('/v1/verify', tampered, { image })
    expect(response.status).toBe(401)
    expect(response.data.error.code).toBe('invalid_ticket')
  })

  it('§9.2 rejects a ticket whose iss or aud does not match', async () => {
    for (const overrides of [{ iss: 'someone-else' }, { aud: 'some-other-service' }]) {
      const response = await call('/v1/verify', forgedTicket(overrides), { image })
      expect(response.status).toBe(401)
      expect(response.data.error.code).toBe('invalid_ticket')
    }
  })

  it('§9.3 rejects tickets whose exp - iat exceeds 300 seconds', async () => {
    const now = Math.floor(Date.now() / 1000)
    const long = await call('/v1/verify', forgedTicket({ iat: now, exp: now + 301 }), { image })
    expect(long.status).toBe(401)
    expect(long.data.error.code).toBe('invalid_ticket')

    // 边界：恰好 300 秒仍然有效
    const edge = await call('/v1/verify', forgedTicket({ iat: now, exp: now + 300 }), { image })
    expect(edge.status).toBe(200)
  })

  it('§9.6 receipts carry no score field', async () => {
    const verified = await call('/v1/verify', forgedTicket(), { image })
    expect(verified.status).toBe(200)
    for (const token of [enrollReceiptJws, verified.data.receipt]) {
      expect(verifyFaceResult(token, resultPublic, { kid: 'e2e-result' })).toBeTruthy()
      expect(payloadOf(token)).not.toHaveProperty('score')
    }
  })

  it('§9.7 identify receipts list matches as {sub} only, without scores', async () => {
    const identified = await call(
      '/v1/identify',
      ticket('identify', { group: contractGroup }),
      { image },
    )
    expect(identified.status).toBe(200)
    const receipt = verifyFaceResult(identified.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.outcome).toBe('identified')
    expect(receipt.matches?.map(match => match.sub)).toContain(contractSubject)
    for (const match of receipt.matches ?? []) {
      expect(Object.keys(match)).toEqual(['sub'])
    }
    expect(JSON.stringify(payloadOf(identified.data.receipt))).not.toContain('"score"')
  })

  it('§9.8 an admin_delete token used on admin_stats returns 403 forbidden', async () => {
    const response = await get('/v1/admin/stats', deleteToken)
    expect(response.status).toBe(403)
    expect(response.data.error.code).toBe('forbidden')
  })

  it('§9.10 rejects admin_config groups with duplicates or illegal characters', async () => {
    const before = await identifyState()

    const duplicate = await call(
      '/v1/admin/identify-config',
      adminRequest({ sub: 'config', purpose: 'admin_config', identify: { enabled: true, groups: ['g1', 'g1'] } }),
      {},
    )
    expect(duplicate.status).toBe(401)
    expect(duplicate.data.error.code).toBe('invalid_admin_token')

    const illegal = await call(
      '/v1/admin/identify-config',
      adminRequest({ sub: 'config', purpose: 'admin_config', identify: { enabled: true, groups: ['bad group!'] } }),
      {},
    )
    expect(illegal.status).toBe(401)
    expect(illegal.data.error.code).toBe('invalid_admin_token')

    expect(await identifyState()).toEqual(before)
  })

  it('§9.9 replaying the same admin_delete request returns 409 request_reused', async () => {
    const first = await call('/v1/admin/delete', deleteToken, {})
    expect(first.status).toBe(200)
    expect(first.data.deleted).toBe(true)

    const replay = await call('/v1/admin/delete', deleteToken, {})
    expect(replay.status).toBe(409)
    expect(replay.data.error.code).toBe('request_reused')
  })

  it('§9.11 deletion receipt binds the admin jti and reports outcome=deleted', async () => {
    // 用一次性 subject 登记后删除，避免影响其他用例共用的 subject。
    const throwaway = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const enrolled = await call('/v1/enroll', ticket('enroll', { sub: throwaway, group: contractGroup }), { image: imageB })
    expect(enrolled.status).toBe(201)

    const fresh = adminRequest({ sub: throwaway, purpose: 'admin_delete' })
    const response = await call('/v1/admin/delete', fresh, {})
    expect(response.status).toBe(200)

    const receipt = verifyFaceDeletionReceipt(response.data.receipt, resultPublic, { kid: 'e2e-result' })
    expect(receipt.jti).toBe(payloadOf(fresh).jti)
    expect(receipt.outcome).toBe('deleted')

    const verifyAgain = await call('/v1/verify', forgedTicket({ sub: throwaway }), { image: imageB })
    expect(verifyAgain.status).toBe(409)
    expect(verifyAgain.data.error.code).toBe('subject_not_enrolled')
  })

  it('§9.19 receipts never carry subject name, phone, employee number or template data', async () => {
    const response = await call('/v1/verify', forgedTicket(), {
      image,
      name: '张三',
      phone: '13800000000',
      employeeNo: 'E-0001',
      embedding: [0.5, 0.5],
    })
    expect(response.status).toBe(200)
    const payload = payloadOf(response.data.receipt)
    const text = JSON.stringify(payload)
    for (const secret of ['张三', '13800000000', 'E-0001']) {
      expect(text).not.toContain(secret)
    }
    for (const key of ['name', 'phone', 'employeeNo', 'embedding', 'template']) {
      expect(payload).not.toHaveProperty(key)
    }
  })

  it('§9.20 admin_config without an identify object is rejected and leaves config unchanged', async () => {
    const before = await identifyState()

    const response = await call(
      '/v1/admin/identify-config',
      adminRequest({ sub: 'config', purpose: 'admin_config' }),
      {},
    )
    expect(response.status).toBe(401)
    expect(response.data.error.code).toBe('invalid_admin_token')

    expect(await identifyState()).toEqual(before)
  })
})

describe('face service §9 engine mapping and magic bytes (HTTP engine)', () => {
  const engineDbPath = resolve('data/e2e-face-service-engine.db')
  const engineGroup = 'engine-group'
  const jpeg = (tag: string) =>
    Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`ENGINE:${tag}\n`)]).toString('base64')

  type EngineReply = { status: number, body: unknown, delayMs?: number }
  const okReply = (): EngineReply => ({
    status: 200,
    body: {
      embedding: axisEmbedding(0, 128),
      dim: 128,
      model: 'stub-engine',
      liveness: { passed: true, score: 0.99 },
    },
  })

  let engineServer: ReturnType<typeof createServer> | null = null
  let engineStore: FaceStore | null = null
  let engineBase = ''
  let engineReply: () => EngineReply = okReply
  let engineHits = 0
  let engineAppServer: ReturnType<typeof createServer> | null = null

  beforeAll(async () => {
    engineServer = createServer((req, res) => {
      engineHits++
      req.resume()
      req.on('end', () => {
        const reply = engineReply()
        setTimeout(() => {
          res.writeHead(reply.status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(reply.body))
        }, reply.delayMs ?? 0)
      })
    })
    await new Promise<void>(resolve => engineServer!.listen(0, '127.0.0.1', resolve))
    engineBase = `http://127.0.0.1:${(engineServer.address() as AddressInfo).port}`

    for (const suffix of ['', '-wal', '-shm']) rmSync(engineDbPath + suffix, { force: true })
    const config = loadConfig({
      FACE_PROVIDER: 'http',
      FACE_ENGINE_URL: engineBase,
      FACE_ENGINE_TIMEOUT_MS: '500',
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
    engineStore = new FaceStore(engineDbPath)
    engineAppServer = createServer(createFaceApp({
      config,
      store: engineStore,
    }))
    await new Promise<void>(resolve => engineAppServer!.listen(0, '127.0.0.1', resolve))
  })

  afterEach(() => {
    engineReply = okReply
  })

  afterAll(async () => {
    if (engineAppServer) {
      engineAppServer.closeAllConnections()
      await new Promise<void>(resolve => engineAppServer!.close(() => resolve()))
    }
    engineStore?.close()
    if (engineServer) {
      engineServer.closeAllConnections()
      await new Promise<void>(resolve => engineServer!.close(() => resolve()))
    }
    for (const suffix of ['', '-wal', '-shm']) rmSync(engineDbPath + suffix, { force: true })
  })

  const engineBaseUrl = () => `http://127.0.0.1:${(engineAppServer!.address() as AddressInfo).port}`

  it('control: a well-formed engine reply enrolls', async () => {
    const response = await call(
      '/v1/enroll',
      ticket('enroll', { sub: '66666666-6666-4666-8666-666666666666', group: engineGroup }),
      { image: jpeg('control') },
      engineBaseUrl(),
    )
    expect(response.status).toBe(201)
    expect(verifyFaceResult(response.data.receipt, resultPublic, { kid: 'e2e-result' }).outcome).toBe('enrolled')
  })

  it('§9.12 engine no_face maps to 422 no_face', async () => {
    engineReply = () => ({ status: 422, body: { error: { code: 'no_face', message: 'no face' } } })
    const response = await call(
      '/v1/enroll',
      ticket('enroll', { sub: '77777777-7777-4777-8777-777777777777', group: engineGroup }),
      { image: jpeg('no-face') },
      engineBaseUrl(),
    )
    expect(response.status).toBe(422)
    expect(response.data.error.code).toBe('no_face')
  })

  it('§9.13 engine timeout maps to 503 engine_unavailable with Retry-After', async () => {
    engineReply = () => ({ ...okReply(), delayMs: 1500 })
    const response = await call(
      '/v1/verify',
      ticket('verify', { sub: '66666666-6666-4666-8666-666666666666', group: engineGroup }),
      { image: jpeg('slow') },
      engineBaseUrl(),
    )
    expect(response.status).toBe(503)
    expect(response.data.error.code).toBe('engine_unavailable')
    expect(response.headers.get('retry-after')).toBe('5')
  })

  it('§9.14 engine dim that disagrees with the vector length maps to 502 engine_error', async () => {
    engineReply = () => ({
      status: 200,
      body: {
        embedding: axisEmbedding(0, 64),
        dim: 128,
        model: 'stub-engine',
        liveness: { passed: true, score: 0.99 },
      },
    })
    const response = await call(
      '/v1/enroll',
      ticket('enroll', { sub: '88888888-8888-4888-8888-888888888888', group: engineGroup }),
      { image: jpeg('bad-dim') },
      engineBaseUrl(),
    )
    expect(response.status).toBe(502)
    expect(response.data.error.code).toBe('engine_error')
  })

  it('§9.18 bytes that are not JPEG/PNG/WebP return 400 invalid_image before the engine is called', async () => {
    const token = ticket('verify', { sub: '66666666-6666-4666-8666-666666666666', group: engineGroup })
    const hitsBefore = engineHits
    const response = await call(
      '/v1/verify',
      token,
      { image: Buffer.from('not an image at all, just text').toString('base64') },
      engineBaseUrl(),
    )
    expect(response.status).toBe(400)
    expect(response.data.error.code).toBe('invalid_image')
    expect(engineHits).toBe(hitsBefore)

    // 当前实现：魔数检查在票据消费之后执行，因此同一票据再次使用返回 409。
    const retry = await call('/v1/verify', token, { image: jpeg('after-bad-magic') }, engineBaseUrl())
    expect(retry.status).toBe(409)
    expect(retry.data.error.code).toBe('ticket_reused')
  })
})
