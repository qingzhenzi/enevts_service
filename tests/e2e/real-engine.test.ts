import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  issueFaceTicket,
  loadFacePrivateKey,
  loadFacePublicKey,
  verifyFaceResult,
} from '../../shared/face-protocol'

/**
 * 真实 SeetaFace6 端到端测试：
 * - 只在提供了 SEETA_LIB_DIR / SEETA_MODEL_DIR / 测试图片时运行；
 * - 不提供时显式 skip，不会用 mock 通过；
 * - 启动真实 face-engine + face-service，走 enroll → verify → 活体攻击拒绝。
 *
 * 本地运行：
 *   SEETA_LIB_DIR=/tmp/seeta-py/seetaface/lib/ubuntu \
 *   SEETA_MODEL_DIR=/tmp/seeta-py/seetaface/model \
 *   SEETA_TEST_IMAGE=/tmp/seeta-py/asserts/1.jpg \
 *   SEETA_ATTACK_IMAGE=/tmp/seeta-py/asserts/crop2.jpg \
 *   pnpm exec vitest run tests/e2e/real-engine.test.ts
 */

const libDir = process.env.SEETA_LIB_DIR ?? ''
const modelDir = process.env.SEETA_MODEL_DIR ?? ''
const subjectImage = process.env.SEETA_TEST_IMAGE ?? ''
const attackImage = process.env.SEETA_ATTACK_IMAGE ?? ''
const hasAssets = Boolean(libDir && modelDir && subjectImage && attackImage)
  && existsSync(libDir) && existsSync(modelDir)
  && existsSync(subjectImage) && existsSync(attackImage)

const facePort = 3194
const servicePort = 3193
const faceBase = `http://127.0.0.1:${facePort}`
const serviceBase = `http://127.0.0.1:${servicePort}`
const dbPath = resolve('data/e2e-real-engine.db')
const engineToken = randomBytes(24).toString('base64url')

let engineKeyPrivate: string
let resultKeyPublic: string
let engineProc: ChildProcess | null = null
let serviceProc: ChildProcess | null = null
let serviceLog = ''
let engineLog = ''

function mimeOf(image: Buffer) {
  if (image.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff) return 'image/jpeg'
  if (image.subarray(0, 4).toString('ascii') === 'RIFF') return 'image/webp'
  throw new Error('测试图片不是 JPEG/PNG/WebP')
}

function dataUrl(path: string) {
  const bytes = readFileSync(path)
  return `data:${mimeOf(bytes)};base64,${bytes.toString('base64')}`
}

function ticket(purpose: 'enroll' | 'verify', subjectId: string) {
  const now = Math.floor(Date.now() / 1000)
  return issueFaceTicket({
    sub: subjectId,
    jti: randomBytes(18).toString('base64url'),
    challenge: randomBytes(18).toString('base64url'),
    purpose,
    dev: 'dev_real_e2e',
    group: 'real-e2e',
    nonce: randomBytes(24).toString('base64url'),
    iat: now,
    exp: now + 60,
  }, loadFacePrivateKey(engineKeyPrivate), 'real-e2e-ticket')
}

async function waitFor(url: string, log: () => string) {
  for (let i = 0; i < 150; i++) {
    try {
      const response = await fetch(url)
      if (response.ok) return
    } catch {
      // 还没起来
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  throw new Error(`服务未启动：${url}\n${log()}`)
}

async function post(path: string, token: string, image: string) {
  const response = await fetch(`${serviceBase}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ image }),
  })
  const text = await response.text()
  let data: any = null
  try { data = text ? JSON.parse(text) : null } catch { data = text }
  return { status: response.status, data }
}

const suite = hasAssets ? describe : describe.skip

suite('real SeetaFace6 face-service e2e', () => {
  beforeAll(async () => {
    const keys = await import('../../shared/face-protocol')
    const ticketPair = keys.generateFaceKeyPair()
    const resultPair = keys.generateFaceKeyPair()
    engineKeyPrivate = ticketPair.privateKey
    resultKeyPublic = resultPair.publicKey

    for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true })

    engineProc = spawn('python3', ['main.py'], {
      cwd: resolve('face-engine'),
      env: {
        ...process.env,
        FACE_ENGINE_PROVIDER: 'seeta',
        FACE_ENGINE_HOST: '127.0.0.1',
        FACE_ENGINE_PORT: String(facePort),
        FACE_ENGINE_TOKEN: engineToken,
        FACE_ENGINE_WORKERS: '1',
        FACE_ENGINE_QUEUE: '2',
        FACE_ENGINE_TIMEOUT_MS: '10000',
        FACE_ENGINE_LOG_LEVEL: 'error',
        FACE_ENGINE_SEETA_LIB_DIR: libDir,
        FACE_ENGINE_SEETA_MODEL_DIR: modelDir,
        FACE_ENGINE_MODEL: 'seetaface6-resnet50-1024',
        FACE_ENGINE_MODEL_FAMILY: 'seetaface6',
        FACE_ENGINE_VERSION: '6.1.0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    engineProc.stdout?.on('data', chunk => { engineLog += chunk.toString() })
    engineProc.stderr?.on('data', chunk => { engineLog += chunk.toString() })
    await waitFor(`${faceBase}/healthz`, () => engineLog)

    serviceProc = spawn(process.execPath, ['face-service/src/server.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        FACE_PROVIDER: 'http',
        FACE_ENGINE_URL: faceBase,
        FACE_ENGINE_TOKEN: engineToken,
        FACE_HOST: '127.0.0.1',
        FACE_PORT: String(servicePort),
        FACE_DB_PATH: dbPath,
        FACE_LIVENESS_REQUIRED: 'true',
        FACE_MATCH_THRESHOLD: '0.62',
        FACE_TICKET_KID: 'real-e2e-ticket',
        FACE_RESULT_KID: 'real-e2e-result',
        FACE_TICKET_PUBLIC_KEY: ticketPair.publicKey,
        FACE_RESULT_PRIVATE_KEY: resultPair.privateKey,
        FACE_MASTER_KEY: randomBytes(32).toString('base64url'),
        FACE_ENGINE_TIMEOUT_MS: '10000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    serviceProc.stdout?.on('data', chunk => { serviceLog += chunk.toString() })
    serviceProc.stderr?.on('data', chunk => { serviceLog += chunk.toString() })
    await waitFor(`${serviceBase}/health`, () => serviceLog)
  })

  afterAll(() => {
    serviceProc?.kill('SIGTERM')
    engineProc?.kill('SIGTERM')
    for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true })
  })

  it('enrolls, verifies, and rejects a liveness attack with real SeetaFace6', async () => {
    const subjectId = '66666666-6666-4666-8666-666666666666'
    const subject = dataUrl(subjectImage)
    const attack = dataUrl(attackImage)

    const enrolled = await post('/v1/enroll', ticket('enroll', subjectId), subject)
    expect(enrolled.status).toBe(201)
    const enrollReceipt = verifyFaceResult(enrolled.data.receipt, loadFacePublicKey(resultKeyPublic), {
      kid: 'real-e2e-result',
    })
    expect(enrollReceipt.outcome).toBe('enrolled')
    expect(enrollReceipt.model).toBe('seetaface6-resnet50-1024')

    const verified = await post('/v1/verify', ticket('verify', subjectId), subject)
    expect(verified.status).toBe(200)
    const verifyReceipt = verifyFaceResult(verified.data.receipt, loadFacePublicKey(resultKeyPublic), {
      kid: 'real-e2e-result',
    })
    expect(verifyReceipt.outcome).toBe('match')
    expect(verifyReceipt.liveness).toBe(true)

    const spoofed = await post('/v1/verify', ticket('verify', subjectId), attack)
    expect(spoofed.status).toBe(200)
    const spoofReceipt = verifyFaceResult(spoofed.data.receipt, loadFacePublicKey(resultKeyPublic), {
      kid: 'real-e2e-result',
    })
    expect(spoofReceipt.outcome).toBe('no_match')
    expect(spoofReceipt.liveness).toBe(false)
  })
})
