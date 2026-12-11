#!/usr/bin/env node
/**
 * 门禁终端模拟器：只模拟「设备协议」，不做人脸分析。
 *
 * 浏览器采集图像 -> 本进程以真实设备身份走 HMAC -> 控制面换票 -> 图像直传
 * face-service -> 回执交回控制面。设备令牌/密钥只存在本进程 env，绝不下发浏览器。
 *
 * 零 npm 依赖：node:http / node:crypto / fetch / fs。
 */
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('.', import.meta.url))
const PUBLIC_DIR = join(ROOT, 'public')
// 多帧 burst：最多 12 帧 + 1 张 IR，单帧上限 4 MiB，整体请求体仍受 API_BODY_LIMIT 约束。
const MAX_BURST_FRAMES = 12
const MAX_IMAGE_CHARS = 4 * 1024 * 1024
const API_BODY_LIMIT = 24 * 1024 * 1024
const UPSTREAM_TIMEOUT_MS = 10_000

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
  '.tflite': 'application/octet-stream',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(self), display-capture=(self)',
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src 'self' blob:",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; '),
}

class SimError extends Error {
  constructor(code, message, status = 500, stage = 'request', extra = {}) {
    super(message)
    this.name = 'SimError'
    this.code = code
    this.status = status
    this.stage = stage
    Object.assign(this, extra)
  }
}

function log(level, msg, fields = {}) {
  const record = {
    ts: new Date().toISOString(),
    level,
    msg,
    ...fields,
  }
  console.log(JSON.stringify(record))
}

function failStartup(message) {
  console.error(JSON.stringify({
    ts: new Date().toISOString(),
    level: 'error',
    msg: 'sim.startup.failed',
    message,
  }))
  process.exit(1)
}

function envString(name, fallback = '') {
  const raw = process.env[name]
  return (raw === undefined ? fallback : String(raw)).trim()
}

function envInt(name, fallback, min, max) {
  const raw = envString(name)
  if (!raw) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    failStartup(`${name} 必须是 ${min}..${max} 的整数`)
  }
  return value
}

function normalizeHttpBase(name, raw) {
  if (!raw) return null
  let url
  try {
    url = new URL(raw)
  } catch {
    failStartup(`${name} 不是合法 URL`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    failStartup(`${name} 只支持 http/https`)
  }
  return url.href.replace(/\/+$/, '')
}

function requireEnv(name) {
  const value = envString(name)
  if (!value) failStartup(`${name} 未设置`)
  return value
}

const SIM_PORT = envInt('SIM_PORT', 3210, 1, 65535)
const SIM_LABEL = envString('SIM_LABEL', '门禁终端') || '门禁终端'
const CONTROL_PLANE_URL = normalizeHttpBase(
  'CONTROL_PLANE_URL',
  envString('CONTROL_PLANE_URL', 'http://127.0.0.1:3001'),
)
const DEVICE_TOKEN = requireEnv('DEVICE_TOKEN')
const DEVICE_HMAC_SECRET = requireEnv('DEVICE_HMAC_SECRET')
const PERSON_UID = envString('PERSON_UID', 'E1001') || 'E1001'
const FACE_SERVICE_OVERRIDE = normalizeHttpBase(
  'SIM_FACE_SERVICE_URL',
  envString('SIM_FACE_SERVICE_URL'),
)
const AUTO_CAPTURE_SEC = envInt('SIM_AUTO_CAPTURE_SEC', 0, 0, 3600)
const SIM_DIRECTION = (() => {
  const value = envString('SIM_DIRECTION', 'in').toLowerCase()
  if (value !== 'in' && value !== 'out') failStartup('SIM_DIRECTION 只能是 in 或 out')
  return value
})()

const SIM_MODE = (() => {
  const mode = envString('SIM_MODE', 'verify').toLowerCase()
  if (!['verify', 'identify', 'both'].includes(mode)) {
    failStartup('SIM_MODE 只能是 verify、identify 或 both')
  }
  return mode
})()

const SIM_SECURITY_LEVEL = (() => {
  const level = envString('SIM_SECURITY_LEVEL', 'L1').toUpperCase()
  if (!['L1', 'L2'].includes(level)) {
    failStartup('SIM_SECURITY_LEVEL 只能是 L1 或 L2')
  }
  return level
})()

const SIM_IR_MODE_ENV = (() => {
  const mode = envString('SIM_IR_MODE', 'off').toLowerCase()
  if (!['off', 'optional', 'required'].includes(mode)) {
    failStartup('SIM_IR_MODE 只能是 off、optional 或 required')
  }
  return mode
})()

const SIM_BURST_FRAMES = envInt('SIM_BURST_FRAMES', 6, 1, MAX_BURST_FRAMES)
const SIM_BURST_INTERVAL_MS = envInt('SIM_BURST_INTERVAL_MS', 120, 0, 1000)
const SIM_FRAME_MODE = (() => {
  const mode = envString('SIM_FRAME_MODE', 'off').toLowerCase()
  if (!['off', 'optional', 'required'].includes(mode)) {
    failStartup('SIM_FRAME_MODE 只能是 off、optional 或 required')
  }
  return mode
})()
// off 强制单帧（兼容旧终端，发送 image）；optional/required 按 SIM_BURST_FRAMES 采集并发送 images。
const BURST_FRAMES = SIM_FRAME_MODE === 'off' ? 1 : SIM_BURST_FRAMES

// L1 只使用 RGB：IR 配置被忽略，服务端也不读取/转发 irImage。
const IR_MODE = SIM_SECURITY_LEVEL === 'L1' ? 'off' : SIM_IR_MODE_ENV
const IR_REQUIRED = IR_MODE === 'required'
const IR_ENABLED = IR_MODE !== 'off'

if (SIM_SECURITY_LEVEL === 'L1' && SIM_IR_MODE_ENV !== 'off') {
  log('warning', 'sim.startup.warning', {
    warning: `SIM_SECURITY_LEVEL=L1 会忽略 SIM_IR_MODE=${SIM_IR_MODE_ENV}`,
  })
}

if (PERSON_UID.length > 64) failStartup('PERSON_UID 不能超过 64 个字符')
if (!/^evt_/.test(DEVICE_TOKEN)) {
  log('warning', 'sim.startup.warning', { warning: 'DEVICE_TOKEN 不是 evt_ 前缀，请确认是设备令牌' })
}

// ---------------------------------------------------------------------------
// 设备 HMAC 与上游调用
// ---------------------------------------------------------------------------

function signedHeaders(method, pathWithQuery, rawBody) {
  const timestamp = Math.floor(Date.now() / 1000).toString()
  const nonce = randomBytes(12).toString('hex')
  const bodyHash = createHash('sha256').update(rawBody, 'utf8').digest('hex')
  const payload = [method, pathWithQuery, timestamp, nonce, bodyHash].join('\n')
  const signature = createHmac('sha256', DEVICE_HMAC_SECRET)
    .update(payload, 'utf8')
    .digest('hex')
  return {
    authorization: `Bearer ${DEVICE_TOKEN}`,
    'x-timestamp': timestamp,
    'x-nonce': nonce,
    'x-signature': signature,
  }
}

function upstreamCode(data, fallback) {
  const dataCode = data && typeof data.data === 'object' && data.data !== null
    ? data.data.code
    : null
  const errorCode = data && typeof data.error === 'object' && data.error !== null
    ? data.error.code
    : null
  const code = dataCode ?? errorCode ?? (typeof data?.code === 'string' ? data.code : null)
  return typeof code === 'string' && code ? code.slice(0, 64) : fallback
}

function upstreamMessage(data, fallback) {
  const candidates = [
    data && typeof data.data === 'object' ? data.data.message : null,
    data?.message,
    data?.error?.message,
    data?.statusMessage,
  ]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 300)
  }
  return fallback
}

async function fetchJson(url, options, stage) {
  let response
  try {
    response = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    })
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new SimError('sim_timeout', '上游请求超时', 504, stage)
    }
    const cause = err?.cause?.code ? `（${err.cause.code}）` : ''
    throw new SimError('sim_network_error', `上游服务不可达${cause}`, 502, stage)
  }

  let text
  try {
    text = await response.text()
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new SimError('sim_timeout', '上游请求超时', 504, stage)
    }
    throw new SimError('sim_network_error', '读取上游响应失败', 502, stage)
  }
  let data = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = null
    }
  }
  return { response, data }
}

async function controlRequest(path, { method = 'POST', body, stage }) {
  const rawBody = body === undefined ? '' : JSON.stringify(body)
  const headers = signedHeaders(method, path, rawBody)
  if (rawBody) headers['content-type'] = 'application/json'

  const { response, data } = await fetchJson(
    CONTROL_PLANE_URL + path,
    {
      method,
      headers,
      body: rawBody || undefined,
    },
    stage,
  )

  if (!response.ok) {
    throw new SimError(
      upstreamCode(data, `control_http_${response.status}`),
      upstreamMessage(data, `控制面返回 ${response.status}`),
      502,
      stage,
      { upstreamStatus: response.status },
    )
  }
  if (data && data.ok === false) {
    throw new SimError(
      upstreamCode(data, 'control_error'),
      upstreamMessage(data, '控制面返回错误'),
      502,
      stage,
      { upstreamStatus: response.status },
    )
  }
  return data ?? {}
}

function normalizeFaceBase(value, stage = 'challenge') {
  if (!value) {
    throw new SimError(
      'sim_missing_face_service',
      '控制面未返回 faceServiceUrl，且未设置 SIM_FACE_SERVICE_URL',
      502,
      stage,
    )
  }
  let url
  try {
    url = new URL(value)
  } catch {
    throw new SimError('sim_bad_face_service', 'faceServiceUrl 不是合法 URL', 502, stage)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SimError('sim_bad_face_service', 'faceServiceUrl 只支持 http/https', 502, stage)
  }
  return url.href.replace(/\/+$/, '')
}

async function faceRequest(base, path, ticket, frames, irImage, stage) {
  // 原样转发：legacy 单帧 image、多帧 images 数组互不覆盖；IR 为可选项且未采集时不出现 irImage。
  const payload = {}
  if (frames.image) payload.image = frames.image
  if (frames.images) payload.images = frames.images
  if (irImage) payload.irImage = irImage
  const rawBody = JSON.stringify(payload)
  const { response, data } = await fetchJson(
    normalizeFaceBase(base, stage) + path,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ticket}`,
        'content-type': 'application/json',
      },
      body: rawBody,
    },
    stage,
  )

  if (!response.ok) {
    throw new SimError(
      upstreamCode(data, `face_http_${response.status}`),
      upstreamMessage(data, `人脸服务返回 ${response.status}`),
      502,
      stage,
      { upstreamStatus: response.status },
    )
  }
  if (!data || typeof data.receipt !== 'string' || !data.receipt) {
    throw new SimError('face_missing_receipt', '人脸服务未返回 receipt', 502, stage)
  }
  return data.receipt
}

// ---------------------------------------------------------------------------
// 业务流程
// ---------------------------------------------------------------------------

const FLOWS = {
  verify: {
    challengePath: '/api/device/face/verify-challenge',
    resultPath: '/api/device/face/verify-result',
    facePath: '/v1/verify',
    challengeStage: 'verify-challenge',
    faceStage: 'face-verify',
    resultStage: 'verify-result',
  },
  identify: {
    challengePath: '/api/device/face/identify-challenge',
    resultPath: '/api/device/face/identify-result',
    facePath: '/v1/identify',
    challengeStage: 'identify-challenge',
    faceStage: 'face-identify',
    resultStage: 'identify-result',
  },
  enroll: {
    challengePath: '/api/device/face/enroll-ticket',
    resultPath: '/api/device/face/enroll-result',
    facePath: '/v1/enroll',
    challengeStage: 'enroll-ticket',
    faceStage: 'face-enroll',
    resultStage: 'enroll-result',
  },
}

function successMessage(kind, verified) {
  // 控制面 enroll 回执的 verified 故意为 false（防止 enroll 回执被当通行凭证）；
  // 登记是否成功看 enrolled，不看 verified。
  if (kind === 'enroll') return '登记成功'
  if (kind === 'identify') return verified ? '识别通过' : '未识别到已登记人员'
  return verified ? '验证通过' : '验证未通过，请走卡/PIN 或人工'
}

function failureResult(error, fallbackStage) {
  const sim = error instanceof SimError
    ? error
    : new SimError('sim_internal_error', '模拟器内部错误', 500, fallbackStage)
  return {
    ok: false,
    stage: sim.stage || fallbackStage,
    verified: false,
    decision: 'error',
    person: null,
    message: sim.message,
    code: sim.code,
    upstreamStatus: sim.upstreamStatus ?? null,
  }
}

function asFrameCount(value) {
  if (value === undefined || value === null || value === '') return null
  const count = Number(value)
  return Number.isInteger(count) && count >= 0 ? count : null
}

/**
 * 控制面回执可能把帧统计放在 result.frames 或 result 顶层（frameCount/consistentFrames/consensus）。
 * 只在服务确实返回时透传；旧控制面不返回时保持 undefined，页面不显示。
 */
function extractFrameStats(result) {
  if (!result || typeof result !== 'object') return null
  const containers = []
  if (result.frames && typeof result.frames === 'object' && !Array.isArray(result.frames)) {
    containers.push(result.frames)
  }
  containers.push(result)

  const pick = (keys) => {
    for (const container of containers) {
      for (const key of keys) {
        if (container[key] !== undefined && container[key] !== null) return container[key]
      }
    }
    return null
  }

  const frameCount = asFrameCount(pick(['frameCount', 'count', 'total']))
  const consistentFrames = asFrameCount(pick(['consistentFrames', 'consistent']))
  const rawConsensus = pick(['consensus'])
  const consensus = typeof rawConsensus === 'boolean' ? rawConsensus : null
  if (frameCount === null && consistentFrames === null && consensus === null) return null
  return { frameCount, consistentFrames, consensus }
}

async function runFaceFlow(kind, frames, irImage, options = {}) {
  const flow = FLOWS[kind]
  const started = performance.now()
  const timings = {}
  const irUsed = Boolean(irImage)
  let stage = flow.challengeStage
  let stageKey = 'challengeMs'
  let stageStarted = performance.now()
  let challengeId = null
  let outcome

  try {
    let challengeBody
    if (kind === 'verify') challengeBody = { personUid: options.personUid || PERSON_UID }
    if (kind === 'enroll') {
      challengeBody = {
        personUid: options.personUid || PERSON_UID,
        code: options.code,
      }
    }

    const challenge = await controlRequest(flow.challengePath, {
      body: challengeBody,
      stage: flow.challengeStage,
    })
    challengeId = typeof challenge.challengeId === 'string' ? challenge.challengeId : null
    timings.challengeMs = elapsed(stageStarted)

    const ticket = typeof challenge.ticket === 'string' ? challenge.ticket : ''
    if (!ticket) {
      throw new SimError('sim_bad_ticket', '控制面未返回 ticket', 502, flow.challengeStage)
    }
    const faceBase = FACE_SERVICE_OVERRIDE || challenge.faceServiceUrl

    stage = flow.faceStage
    stageKey = 'faceMs'
    stageStarted = performance.now()
    const receipt = await faceRequest(faceBase, flow.facePath, ticket, frames, irImage, flow.faceStage)
    timings.faceMs = elapsed(stageStarted)

    stage = flow.resultStage
    stageKey = 'resultMs'
    stageStarted = performance.now()
    const result = await controlRequest(flow.resultPath, {
      body: { receipt },
      stage: flow.resultStage,
    })
    timings.resultMs = elapsed(stageStarted)

    const verified = result.verified === true
    const decision = typeof result.decision === 'string' && result.decision
      ? result.decision
      : verified ? 'match' : 'no_match'
    const person = result.person && typeof result.person === 'object'
      ? {
          uid: typeof result.person.uid === 'string' ? result.person.uid : null,
          name: typeof result.person.name === 'string' ? result.person.name : null,
        }
      : null

    let checkin = null
    if (kind !== 'enroll' && verified) {
      stage = 'checkin'
      stageKey = 'checkinMs'
      stageStarted = performance.now()
      try {
        const personUid = person?.uid || PERSON_UID
        const event = await controlRequest('/api/device/events', {
          stage: 'checkin',
          body: {
            personUid,
            occurredAt: new Date().toISOString(),
            clientEventId: challengeId || randomUUID(),
            direction: SIM_DIRECTION,
            meta: {
              method: 'face',
              mode: kind,
              decision,
              securityLevel: SIM_SECURITY_LEVEL,
              irMode: IR_MODE,
              irUsed,
            },
          },
        })
        timings.checkinMs = elapsed(stageStarted)
        checkin = {
          ok: true,
          eventId: event.eventId ?? null,
          direction: event.direction ?? SIM_DIRECTION,
          deduplicated: event.deduplicated === true,
        }
      } catch (error) {
        timings.checkinMs = elapsed(stageStarted)
        const sim = error instanceof SimError
          ? error
          : new SimError('checkin_failed', '打卡记录写入失败', 502, 'checkin')
        checkin = {
          ok: false,
          eventId: null,
          code: sim.code,
          message: sim.message,
        }
      }
    }

    outcome = {
      ok: true,
      stage: 'done',
      verified,
      decision,
      person,
      message: successMessage(kind, verified),
      code: null,
      upstreamStatus: null,
      checkin,
      securityLevel: SIM_SECURITY_LEVEL,
      irMode: IR_MODE,
      irUsed,
    }
    if (kind === 'enroll') outcome.enrolled = result.enrolled === true

    const frameStats = extractFrameStats(result)
    if (frameStats) {
      outcome.frames = frameStats
      if (frameStats.frameCount !== null) outcome.frameCount = frameStats.frameCount
      if (frameStats.consistentFrames !== null) outcome.consistentFrames = frameStats.consistentFrames
      if (frameStats.consensus !== null) outcome.consensus = frameStats.consensus
    }
  } catch (error) {
    if (timings[stageKey] === undefined) timings[stageKey] = elapsed(stageStarted)
    outcome = failureResult(error, stage)
  }

  timings.totalMs = elapsed(started)
  return { ...outcome, securityLevel: SIM_SECURITY_LEVEL, irMode: IR_MODE, irUsed, timings }
}

function elapsed(started) {
  return Math.max(0, Math.round(performance.now() - started))
}

// ---------------------------------------------------------------------------
// HTTP 请求解析/响应
// ---------------------------------------------------------------------------

async function readJson(req) {
  const contentType = String(req.headers['content-type'] ?? '')
  if (!/^application\/json\b/i.test(contentType)) {
    throw new SimError('sim_unsupported_media_type', 'Content-Type 必须是 application/json', 415)
  }

  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > API_BODY_LIMIT) {
    throw new SimError('sim_payload_too_large', `请求体不能超过 ${API_BODY_LIMIT} 字节`, 413)
  }

  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > API_BODY_LIMIT) {
      throw new SimError('sim_payload_too_large', `请求体不能超过 ${API_BODY_LIMIT} 字节`, 413)
    }
    chunks.push(chunk)
  }
  if (!total) throw new SimError('sim_empty_body', '请求体不能为空', 400)

  let parsed
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new SimError('sim_invalid_json', '请求体不是有效 JSON', 400)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SimError('sim_invalid_body', '请求体必须是 JSON 对象', 400)
  }
  return parsed
}

/**
 * 请求帧解析：优先 images: string[]（多帧 burst），同时保留旧终端的单个 image。
 * 只做字符串/长度校验，不解码、不落盘、不打印；原样交给 face-service 再校验图像内容。
 * 单帧上限 MAX_IMAGE_CHARS，总长上限 API_BODY_LIMIT，帧数上限 MAX_BURST_FRAMES。
 */
function resolveFrames(body) {
  let images = null
  let image = null
  let total = 0

  if (body.images !== undefined && body.images !== null) {
    if (!Array.isArray(body.images)) {
      throw new SimError('sim_bad_images', 'images 必须是字符串数组', 400)
    }
    if (body.images.length === 0) {
      throw new SimError('sim_missing_image', 'images 至少需要一帧', 400)
    }
    if (body.images.length > MAX_BURST_FRAMES) {
      throw new SimError(
        'sim_too_many_frames',
        `images 最多 ${MAX_BURST_FRAMES} 帧，本次收到 ${body.images.length} 帧`,
        400,
      )
    }
    images = body.images.map((value, index) => {
      if (typeof value !== 'string' || !value.trim()) {
        throw new SimError('sim_bad_images', `images[${index}] 必须是非空字符串`, 400)
      }
      const frame = value.trim()
      if (frame.length > MAX_IMAGE_CHARS) {
        throw new SimError('sim_image_too_large', `images[${index}] 过大`, 413)
      }
      total += frame.length
      if (total > API_BODY_LIMIT) {
        throw new SimError('sim_payload_too_large', 'images 总大小超过限制', 413)
      }
      return frame
    })
  }

  if (body.image !== undefined && body.image !== null) {
    if (typeof body.image !== 'string' || !body.image.trim()) {
      throw new SimError('sim_missing_image', 'image 必填', 400)
    }
    image = body.image.trim()
    if (image.length > MAX_IMAGE_CHARS) {
      throw new SimError('sim_image_too_large', 'image 过大', 413)
    }
    total += image.length
    if (total > API_BODY_LIMIT) {
      throw new SimError('sim_payload_too_large', '图像总大小超过限制', 413)
    }
  }

  if (!images && !image) {
    throw new SimError('sim_missing_image', 'image 或 images 必填', 400)
  }
  return { images, image }
}

/**
 * irImage 的本地策略：
 * - L1 / off：完全忽略，连格式都不校验，也不转发；
 * - optional：有就透传，没有也放行；
 * - required：必须提供，缺失时在换票前直接 400，不浪费一次性票据。
 *
 * 只做字符串/长度校验，不解码、不落盘、不打印。
 */
function resolveIrImage(body) {
  if (!IR_ENABLED) return null

  const raw = body.irImage
  if (raw === undefined || raw === null || raw === '') {
    if (IR_REQUIRED) {
      throw new SimError(
        'sim_ir_required',
        '当前安全等级为 L2 且 IR 模式为 required，必须打开 IR 摄像头并上传 irImage',
        400,
        'guard',
      )
    }
    return null
  }
  if (typeof raw !== 'string') {
    throw new SimError('sim_bad_ir_image', 'irImage 必须是字符串', 400, 'guard')
  }
  const irImage = raw.trim()
  if (!irImage) {
    if (IR_REQUIRED) {
      throw new SimError('sim_ir_required', 'IR required 模式下 irImage 不能为空', 400, 'guard')
    }
    return null
  }
  if (irImage.length > MAX_IMAGE_CHARS) {
    throw new SimError('sim_ir_image_too_large', 'irImage 过大', 413, 'guard')
  }
  return irImage
}

function requireCode(body) {
  const code = typeof body.code === 'string' ? body.code.trim() : ''
  if (!code) throw new SimError('sim_missing_code', '登记码 code 必填', 400)
  if (code.length > 32) throw new SimError('sim_bad_code', '登记码不能超过 32 个字符', 400)
  return code
}

function optionalPersonUid(body) {
  if (body.personUid === undefined || body.personUid === null) return null
  if (typeof body.personUid !== 'string') {
    throw new SimError('sim_bad_person_uid', 'personUid 必须是字符串', 400)
  }
  const value = body.personUid.trim()
  if (!value || value.length > 64) {
    throw new SimError('sim_bad_person_uid', 'personUid 必填且不超过 64 个字符', 400)
  }
  return value
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res._simStatus = status
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function sendApiError(res, error, stage = 'request') {
  const sim = error instanceof SimError ? error : new SimError('sim_internal_error', '模拟器内部错误', 500, stage)
  sendJson(res, sim.status, {
    ok: false,
    stage: sim.stage || stage,
    verified: false,
    decision: 'error',
    person: null,
    message: sim.message,
    code: sim.code,
    timings: {},
  })
}

async function serveStatic(res, file) {
  const data = await readFile(join(PUBLIC_DIR, file))
  res._simStatus = 200
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'content-type': MIME_TYPES[extname(file)] ?? 'application/octet-stream',
    'cache-control': extname(file) === '.js' || extname(file) === '.mjs' ? 'no-store' : 'no-cache',
    'content-length': data.length,
  })
  res.end(data)
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

async function handleApi(req, res, path) {
  if (path === '/api/config') {
    if (req.method !== 'GET') {
      res.setHeader('allow', 'GET')
      throw new SimError('sim_method_not_allowed', '只支持 GET', 405)
    }
    // 设备策略以控制面 meta 为准：后台把 L2 改成 L1 后，刷新页面即可切 1:N，
    // 不需要改终端 env。拿不到控制面时退回 env，保证离线也能显示。
    let meta = {}
    try {
      const hb = await controlRequest('/api/device/heartbeat', { stage: 'config' })
      if (hb && hb.device && hb.device.meta && typeof hb.device.meta === 'object') meta = hb.device.meta
    } catch { /* 控制面离线时用 env */ }
    const securityLevel = meta.securityLevel === 'L1' || meta.securityLevel === 'L2'
      ? meta.securityLevel
      : SIM_SECURITY_LEVEL
    const faceMode = meta.faceMode === 'verify' || meta.faceMode === 'identify' || meta.faceMode === 'both'
      ? meta.faceMode
      : SIM_MODE
    const irMode = meta.irMode === 'off' || meta.irMode === 'optional' || meta.irMode === 'required'
      ? meta.irMode
      : IR_MODE
    const frameMode = meta.frameMode === 'off' || meta.frameMode === 'optional' || meta.frameMode === 'required'
      ? meta.frameMode
      : SIM_FRAME_MODE
    sendJson(res, 200, {
      label: SIM_LABEL,
      mode: faceMode,
      personUid: PERSON_UID,
      controlPlane: CONTROL_PLANE_URL,
      faceService: FACE_SERVICE_OVERRIDE,
      autoCaptureSec: AUTO_CAPTURE_SEC,
      direction: SIM_DIRECTION,
      securityLevel,
      irMode,
      irRequired: securityLevel === 'L2' && irMode === 'required',
      burstFrames: frameMode === 'off' ? 1 : BURST_FRAMES,
      burstIntervalMs: SIM_BURST_INTERVAL_MS,
      frameMode,
    })
    return
  }

  if (path === '/api/heartbeat') {
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      throw new SimError('sim_method_not_allowed', '只支持 POST', 405)
    }
    const started = performance.now()
    try {
      const data = await controlRequest('/api/device/heartbeat', { stage: 'heartbeat' })
      sendJson(res, 200, {
        ok: true,
        stage: 'heartbeat',
        serverTime: data.serverTime ?? null,
        device: data.device ?? null,
        config: data.config ?? null,
        timings: { heartbeatMs: elapsed(started), totalMs: elapsed(started) },
      })
    } catch (error) {
      const failed = failureResult(error, 'heartbeat')
      sendJson(res, 200, {
        ...failed,
        timings: { heartbeatMs: elapsed(started), totalMs: elapsed(started) },
      })
    }
    return
  }

  if (path === '/api/verify' || path === '/api/identify' || path === '/api/enroll') {
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      throw new SimError('sim_method_not_allowed', '只支持 POST', 405)
    }
    if (path === '/api/verify' && SIM_MODE === 'identify') {
      throw new SimError('sim_mode_disabled', '当前 SIM_MODE=identify，未开启 1:1', 403, 'guard')
    }
    if (path === '/api/identify' && SIM_MODE === 'verify') {
      throw new SimError('sim_mode_disabled', '当前 SIM_MODE=verify，未开启 1:N', 403, 'guard')
    }

    const body = await readJson(req)
    const frames = resolveFrames(body)
    const irImage = resolveIrImage(body)

    if (path === '/api/verify') {
      const result = await runFaceFlow('verify', frames, irImage, { personUid: optionalPersonUid(body) })
      log('info', 'sim.flow', {
        kind: 'verify',
        ok: result.ok,
        stage: result.stage,
        code: result.code,
        verified: result.verified,
        decision: result.decision,
        irUsed: result.irUsed,
        irMode: result.irMode,
        frameMode: SIM_FRAME_MODE,
        frames: frames.images?.length ?? 1,
        durationMs: result.timings.totalMs,
      })
      sendJson(res, 200, result)
      return
    }

    if (path === '/api/identify') {
      const result = await runFaceFlow('identify', frames, irImage)
      log('info', 'sim.flow', {
        kind: 'identify',
        ok: result.ok,
        stage: result.stage,
        code: result.code,
        verified: result.verified,
        decision: result.decision,
        irUsed: result.irUsed,
        irMode: result.irMode,
        frameMode: SIM_FRAME_MODE,
        frames: frames.images?.length ?? 1,
        durationMs: result.timings.totalMs,
      })
      sendJson(res, 200, result)
      return
    }

    const code = requireCode(body)
    const personUid = optionalPersonUid(body)
    const result = await runFaceFlow('enroll', frames, irImage, { code, personUid })
    log('info', 'sim.flow', {
      kind: 'enroll',
      ok: result.ok,
      stage: result.stage,
      code: result.code,
      verified: result.verified,
      decision: result.decision,
      irUsed: result.irUsed,
      irMode: result.irMode,
      frameMode: SIM_FRAME_MODE,
      frames: frames.images?.length ?? 1,
      durationMs: result.timings.totalMs,
    })
    sendJson(res, 200, result)
    return
  }

  throw new SimError('sim_not_found', '接口不存在', 404)
}

const STATIC_ROUTES = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/app.js', 'app.js'],
  ['/style.css', 'style.css'],
  ['/live.js', 'live.js'],
  ['/models/face_landmarker.task', 'models/face_landmarker.task'],
  ['/models/face_0.png', 'models/face_0.png'],
  ['/vendor/mediapipe/vision_bundle.mjs', 'vendor/mediapipe/vision_bundle.mjs'],
  ['/vendor/mediapipe/wasm/vision_wasm_internal.js', 'vendor/mediapipe/wasm/vision_wasm_internal.js'],
  ['/vendor/mediapipe/wasm/vision_wasm_internal.wasm', 'vendor/mediapipe/wasm/vision_wasm_internal.wasm'],
  ['/vendor/mediapipe/wasm/vision_wasm_module_internal.js', 'vendor/mediapipe/wasm/vision_wasm_module_internal.js'],
  ['/vendor/mediapipe/wasm/vision_wasm_module_internal.wasm', 'vendor/mediapipe/wasm/vision_wasm_module_internal.wasm'],
])

async function handleRequest(req, res) {
  const started = performance.now()
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname
  let status = 500

  try {
    if (path === '/telemetry-disabled') {
      res._simStatus = 204
      res.writeHead(204, SECURITY_HEADERS)
      res.end()
      status = 204
      return
    }

    if (path === '/favicon.ico') {
      res._simStatus = 204
      res.writeHead(204, SECURITY_HEADERS)
      res.end()
      status = 204
      return
    }

    if (path.startsWith('/api/')) {
      await handleApi(req, res, path)
      status = res._simStatus ?? 200
      return
    }

    if (req.method === 'GET' && STATIC_ROUTES.has(path)) {
      await serveStatic(res, STATIC_ROUTES.get(path))
      status = 200
      return
    }

    throw new SimError('sim_not_found', 'Not found', 404)
  } catch (error) {
    const sim = error instanceof SimError
      ? error
      : new SimError('sim_internal_error', '模拟器内部错误', 500)
    if (!res.headersSent) sendApiError(res, sim, sim.stage)
    status = res._simStatus ?? sim.status
    if (sim.status >= 500) {
      log('error', 'sim.request.error', {
        path: path.startsWith('/api/') ? path : '<static>',
        code: sim.code,
        errorType: error instanceof Error ? error.name : 'unknown',
      })
    }
  } finally {
    log('info', 'sim.request', {
      method: req.method,
      path: path.startsWith('/api/') ? path : '<static>',
      status,
      durationMs: elapsed(started),
    })
  }
}

const server = createServer((req, res) => {
  handleRequest(req, res).catch((error) => {
    log('error', 'sim.request.unhandled', {
      errorType: error instanceof Error ? error.name : 'unknown',
    })
    if (!res.headersSent) sendApiError(res, new SimError('sim_internal_error', '模拟器内部错误', 500))
    else res.destroy()
  })
})

server.requestTimeout = 20_000
server.headersTimeout = 15_000

server.on('error', (error) => {
  log('error', 'sim.server.error', { message: error.message })
  process.exit(1)
})

server.listen(SIM_PORT, '127.0.0.1', () => {
  log('info', 'sim.started', {
    url: `http://127.0.0.1:${SIM_PORT}`,
    label: SIM_LABEL,
    mode: SIM_MODE,
    personUid: PERSON_UID,
    controlPlane: CONTROL_PLANE_URL,
    faceService: FACE_SERVICE_OVERRIDE,
    autoCaptureSec: AUTO_CAPTURE_SEC,
    securityLevel: SIM_SECURITY_LEVEL,
    irMode: IR_MODE,
    irRequired: IR_REQUIRED,
    frameMode: SIM_FRAME_MODE,
    burstFrames: BURST_FRAMES,
    burstIntervalMs: SIM_BURST_INTERVAL_MS,
  })
})

let closing = false
function shutdown(signal) {
  if (closing) return
  closing = true
  log('info', 'sim.stopping', { signal })
  server.close(() => {
    log('info', 'sim.stopped')
    process.exit(0)
  })
  setTimeout(() => process.exit(1), 5_000).unref()
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
