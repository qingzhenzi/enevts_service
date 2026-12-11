import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import type { KeyObject } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { FaceServiceConfig } from './config.ts'
import { FaceStore } from './db.ts'
import { createProvider, FaceProviderError, type AnalyzeResult, type FaceProvider } from './provider.ts'
import {
  createIrLivenessProvider,
  IrLivenessError,
  type IrLivenessProvider,
} from './ir-liveness.ts'
import {
  decryptTemplate,
  deriveKek,
  encryptTemplate,
  nextTemplateVersion,
  TemplateCryptoError,
} from './crypto.ts'
import { cosineSimilarity, decideMatch, VectorError } from './vector.ts'
import {
  FaceProtocolError,
  faceFrameModeOf,
  faceIrModeOf,
  faceSecurityLevelOf,
  issueFaceDeletionReceipt,
  issueFaceResult,
  verifyFaceAdminRequest,
  verifyFaceTicket,
  type FaceAdminClaims,
  type FaceAdminPurpose,
  type FaceFrameMode,
  type FaceIrMode,
  type FaceSecurityLevel,
  type FaceTicketClaims,
  type FacePurpose,
} from '../../shared/face-protocol.ts'

const SERVICE_VERSION = '0.1.0'

export interface FaceAppDeps {
  config: FaceServiceConfig
  store: FaceStore
  provider?: FaceProvider
  /** 测试/私有部署可注入；默认按 config 构造 HTTP provider，未配置时 configured=false */
  irProvider?: IrLivenessProvider
  startedAt?: number
}

class HttpError extends Error {
  readonly status: number
  readonly code: string
  readonly retryAfterSec?: number

  constructor(status: number, code: string, message: string, retryAfterSec?: number) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
    this.retryAfterSec = retryAfterSec
  }
}

interface RequestContext {
  req: IncomingMessage
  res: ServerResponse
  requestId: string
  ip: string
  method: string
  path: string
  startedAt: number
}

interface Bucket {
  tokens: number
  updatedAt: number
}

class RateLimiter {
  private readonly buckets = new Map<string, Bucket>()
  private lastSweep = 0

  consume(key: string, capacity: number, refillPerSec: number): { allowed: boolean, retryAfterSec: number } {
    const now = Date.now()
    if (now - this.lastSweep > 60_000) {
      this.lastSweep = now
      for (const [name, bucket] of this.buckets) {
        if (bucket.updatedAt < now - 10 * 60_000) this.buckets.delete(name)
      }
    }

    let bucket = this.buckets.get(key)
    if (!bucket) {
      bucket = { tokens: capacity, updatedAt: now }
      this.buckets.set(key, bucket)
    } else {
      bucket.tokens = Math.min(capacity, bucket.tokens + (now - bucket.updatedAt) / 1000 * refillPerSec)
      bucket.updatedAt = now
    }

    if (bucket.tokens < 1) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((1 - bucket.tokens) / refillPerSec)) }
    }
    bucket.tokens -= 1
    return { allowed: true, retryAfterSec: 0 }
  }
}

function log(level: 'info' | 'warn' | 'error', msg: string, fields: Record<string, unknown> = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields })
  ;(level === 'error' ? process.stderr : process.stdout).write(`${line}\n`)
}

function serviceIp(req: IncomingMessage, trustProxy: boolean) {
  const socket = req.socket.remoteAddress ?? 'unknown'
  if (!trustProxy) return socket

  const raw = req.headers['x-forwarded-for']
  const first = Array.isArray(raw) ? raw[0] : raw?.split(',')[0]
  const candidate = first?.trim()
  return candidate && isIP(candidate) ? candidate : socket
}

function readRequestId(req: IncomingMessage) {
  const raw = req.headers['x-request-id']
  const value = Array.isArray(raw) ? raw[0] : raw
  if (typeof value === 'string' && /^[A-Za-z0-9._-]{8,64}$/.test(value)) return value
  return randomUUID()
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, 'body_too_large', '请求体过大')
  }

  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > maxBytes) {
      throw new HttpError(413, 'body_too_large', '请求体过大')
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks, total)
}

async function readJson(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const type = String(req.headers['content-type'] ?? '')
  if (!/^application\/json\b/i.test(type)) {
    throw new HttpError(415, 'unsupported_media_type', 'Content-Type 必须是 application/json')
  }

  const raw = await readBody(req, maxBytes)
  if (!raw.length) throw new HttpError(400, 'empty_body', '请求体不能为空')

  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new HttpError(400, 'invalid_json', '请求体不是有效 JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid_body', '请求体必须是 JSON 对象')
  }
  return parsed as Record<string, unknown>
}

/** 只接受 JPEG/PNG/WebP 的 base64 或 data URL；解码前先按字符串长度挡住超大输入 */
function decodeImage(value: unknown, maxBytes: number): { image: Buffer, mime: string } {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, 'missing_image', 'image 必填')
  }

  let mime = 'image/jpeg'
  let base64 = value.trim()

  const match = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([\s\S]+)$/i.exec(base64)
  if (match) {
    mime = match[1]!.toLowerCase()
    base64 = match[2]!
  }

  base64 = base64.replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new HttpError(400, 'invalid_image', 'image 不是有效的 base64')
  }
  if (base64.length > Math.ceil(maxBytes * 4 / 3) + 16) {
    throw new HttpError(413, 'image_too_large', `图片不能超过 ${maxBytes} 字节`)
  }

  const image = Buffer.from(base64, 'base64')
  if (!image.length) throw new HttpError(400, 'invalid_image', '图片为空')
  if (image.length > maxBytes) {
    throw new HttpError(413, 'image_too_large', `图片不能超过 ${maxBytes} 字节`)
  }

  return { image, mime }
}

/**
 * IR 图复用 decodeImage 的解析/限长逻辑，但错误码必须指向 irImage：
 * 否则终端只看到“image 无效”，会把 RGB 重新采集一遍。
 */
function decodeIrImage(value: unknown, maxBytes: number): { image: Buffer, mime: string } {
  try {
    return decodeImage(value, maxBytes)
  } catch (err) {
    if (err instanceof HttpError) {
      if (err.code === 'image_too_large') {
        throw new HttpError(413, 'ir_image_too_large', `IR 图片不能超过 ${maxBytes} 字节`)
      }
      throw new HttpError(400, 'invalid_ir_image', 'irImage 不是有效的 base64 图片')
    }
    throw err
  }
}

function hasUsableImage(value: unknown) {
  return typeof value === 'string' && value.trim().length > 0
}

export interface DecodedFrame {
  image: Buffer
  mime: string
}

/**
 * 请求帧解析：优先 images: string[]（多帧 burst），兼容旧终端的单个 image。
 * 帧数在这里就按 burstMaxFrames 挡掉，避免把超长数组带进引擎/哈希。
 * 每帧解码失败仍返回 invalid_image，终端只需重采该帧即可。
 */
function decodeFrames(
  body: Record<string, unknown>,
  maxBytes: number,
  maxFrames: number,
): DecodedFrame[] {
  let raw: unknown[]
  if (Array.isArray(body.images)) {
    if (body.images.length === 0) {
      throw new HttpError(400, 'missing_image', 'images 至少需要一帧')
    }
    raw = body.images
  } else if (body.images !== undefined && body.images !== null) {
    throw new HttpError(400, 'invalid_images', 'images 必须是字符串数组')
  } else {
    // 旧终端只发 image；按单帧处理，后续逻辑完全一致。
    raw = [body.image]
  }

  if (raw.length > maxFrames) {
    throw new HttpError(400, 'too_many_frames', `最多接受 ${maxFrames} 帧，本次收到 ${raw.length} 帧`)
  }

  return raw.map((value) => {
    const frame = decodeImage(value, maxBytes)
    return { image: frame.image, mime: frame.mime }
  })
}

/** 无论成功失败都清掉解码后的图像缓冲；帧里只有原始字节，不含日志/回执 */
function destroyFrames(frames: DecodedFrame[] | null | undefined) {
  if (!frames) return
  for (const frame of frames) frame.image.fill(0)
}

/** 多帧 embedding 的归一化均值；sum 先累加再做一次 L2，避免直接平均后范数漂移 */
function meanNormalizedEmbedding(vectors: number[][], dim: number): number[] {
  const sum = new Array<number>(dim).fill(0)
  for (const vector of vectors) {
    if (vector.length !== dim) throw new VectorError('dimension_mismatch', '多帧向量维度不一致')
    for (let i = 0; i < dim; i++) sum[i] += vector[i]!
  }

  let normSq = 0
  for (let i = 0; i < dim; i++) normSq += sum[i]! * sum[i]!
  const norm = Math.sqrt(normSq)
  if (!Number.isFinite(norm) || norm < 1e-12) {
    throw new VectorError('bad_embedding', '多帧向量均值为 0')
  }

  for (let i = 0; i < dim; i++) sum[i] = sum[i]! / norm
  return sum
}

/** 样本标准差（总体）；单帧返回 0，用于判断 burst 内分数是否稳定 */
function scoreStdDev(scores: number[]): number {
  if (scores.length <= 1) return 0
  const mean = scores.reduce((total, score) => total + score, 0) / scores.length
  const variance = scores.reduce((total, score) => total + (score - mean) ** 2, 0) / scores.length
  return Math.sqrt(variance)
}

function sendJson(res: ServerResponse, status: number, payload: unknown, requestId: string, extraHeaders: Record<string, string> = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-request-id': requestId,
    ...extraHeaders,
  })
  res.end(body)
}

function authToken(req: IncomingMessage) {
  const header = req.headers.authorization
  if (typeof header !== 'string') return null
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match?.[1]?.trim() || null
}

function ticketFromRequest(req: IncomingMessage, publicKey: KeyObject, kid?: string): FaceTicketClaims {
  const token = authToken(req)
  if (!token) throw new HttpError(401, 'missing_ticket', '缺少人脸票据')

  try {
    return verifyFaceTicket(token, publicKey, { kid })
  } catch {
    throw new HttpError(401, 'invalid_ticket', '人脸票据无效或已过期')
  }
}

function errorPayload(err: unknown): { status: number, code: string, message: string, retryAfterSec?: number } {
  if (err instanceof HttpError) {
    return { status: err.status, code: err.code, message: err.message, retryAfterSec: err.retryAfterSec }
  }
  if (err instanceof FaceProtocolError) {
    return { status: 401, code: 'invalid_receipt', message: '回执或票据无效' }
  }
  if (err instanceof FaceProviderError) {
    if (err.code === 'engine_unreachable' || err.code === 'engine_unavailable' || err.code === 'engine_timeout') {
      return { status: 503, code: 'engine_unavailable', message: '人脸引擎暂时不可用', retryAfterSec: 5 }
    }
    if (err.code === 'engine_no_face') {
      return { status: 422, code: 'no_face', message: '未检测到人脸，请重新采集' }
    }
    if (err.code === 'bad_image') {
      return { status: 400, code: 'invalid_image', message: '图片无法解析，请重新采集' }
    }
    if (err.code === 'engine_auth_failed') {
      return { status: 500, code: 'engine_auth_failed', message: '人脸引擎鉴权失败' }
    }
    return { status: 502, code: 'engine_error', message: '人脸分析失败' }
  }
  if (err instanceof TemplateCryptoError) {
    return { status: 500, code: 'template_unavailable', message: '模板暂时不可用' }
  }
  if (err instanceof VectorError) {
    return { status: 422, code: 'bad_embedding', message: '人脸数据无效' }
  }
  return { status: 500, code: 'internal_error', message: '服务内部错误' }
}

export function createFaceApp(deps: FaceAppDeps) {
  const { config, store } = deps
  const provider = deps.provider ?? createProvider(config)
  const irProvider = deps.irProvider ?? createIrLivenessProvider(config)
  const startedAt = deps.startedAt ?? Date.now()
  const limiter = new RateLimiter()

  const keks = [deriveKek(config.masterKey), ...config.previousMasterKeys.map(deriveKek)]

  /**
   * 票据上的多帧策略。旧票据不带 frameMode/minFrames/minConsistent 时按 off +
   * 本地缺省阈值（默认 6/4）解释；请求里即使带多帧也照常逐帧分析。
   */
  interface FramePolicy {
    mode: FaceFrameMode
    minFrames: number
    minConsistent: number
  }

  function framePolicyOf(ticket: FaceTicketClaims): FramePolicy {
    const mode = faceFrameModeOf(ticket)
    // 票据显式下发的阈值优先；旧控制面/手工票据缺省时回退到本服务配置（默认 6/4）。
    // 不能把 minFrames 收敛到 burstMaxFrames：那会悄悄削弱 required 策略，
    // 宁可让 maxFramesFor 为这张票据放宽到 minFrames。
    const minFrames = Math.max(1, Math.min(ticket.minFrames ?? config.burstMinFrames, 16))
    const minConsistent = Math.max(1, Math.min(
      ticket.minConsistent ?? config.burstMinConsistent,
      minFrames,
    ))
    return { mode, minFrames, minConsistent }
  }

  /** required 票据要求解码至少 minFrames 帧；即使本地 burstMaxFrames 配小了也要放行到位 */
  function maxFramesFor(policy: FramePolicy) {
    return Math.max(config.burstMaxFrames, policy.mode === 'required' ? policy.minFrames : 0)
  }

  /**
   * 帧数不足是请求前置条件不满足：必须在 admitRequest 之前返回 400，
   * 否则一次性票据会被白白烧掉，终端补帧也无法重试。
   */
  function assertEnoughFrames(policy: FramePolicy, frameCount: number) {
    if (policy.mode === 'required' && frameCount < policy.minFrames) {
      throw new HttpError(
        400,
        'insufficient_frames',
        `该票据要求至少 ${policy.minFrames} 帧，本次只收到 ${frameCount} 帧`,
      )
    }
  }

  /**
   * off 只允许单帧（防止旧设备/攻击者用 12 帧放大 1:N 比对或平均模板）；
   * 非 off 模式拒绝重复帧，避免复制同一帧满足 consensus。
   */
  function assertFrameRequest(policy: FramePolicy, frames: DecodedFrame[]) {
    if (policy.mode === 'off' && frames.length > 1) {
      throw new HttpError(400, 'multi_frame_not_allowed', '该设备帧策略为 off，只能提交单帧')
    }
    if (policy.mode !== 'off' && frames.length > 1) {
      const seen = new Set<string>()
      for (const frame of frames) {
        const digest = createHash('sha256').update(frame.image).digest('hex')
        if (seen.has(digest)) {
          throw new HttpError(400, 'duplicate_frames', '多帧请求包含重复帧，请重新采集')
        }
        seen.add(digest)
      }
    }
  }

  /** L2 不允许用 FACE_LIVENESS_REQUIRED=false 把活体声明降级成“无条件 true”。 */
  function assertLivenessForTicket(ticket: FaceTicketClaims) {
    if (faceSecurityLevelOf(ticket) === 'L2' && !config.livenessRequired) {
      throw new HttpError(503, 'liveness_disabled_for_l2', 'L2 设备要求活体，但当前服务关闭了活体检测')
    }
  }

  /**
   * 登记时计算每帧与其它帧的平均余弦；离群帧（换人/遮挡/模糊）不参与模板。
   * 这是登记一致性，不是身份验证；它防止把两个人的脸平均进同一个模板。
   */
  function pairwiseConsistentFrames(vectors: number[][]): { consistent: number, flags: boolean[] } {
    const n = vectors.length
    if (n <= 1) return { consistent: n, flags: vectors.map(() => true) }
    const flags: boolean[] = []
    for (let i = 0; i < n; i++) {
      let total = 0
      for (let j = 0; j < n; j++) {
        if (i === j) continue
        total += cosineSimilarity(vectors[i]!, vectors[j]!)
      }
      flags.push(total / (n - 1) >= config.burstMinPairwise)
    }
    return { consistent: flags.filter(Boolean).length, flags }
  }

  /**
   * 多帧共识：off 恒 true（旧行为）；required 必须达到帧数/一致帧；
   * optional 单帧 true，多帧要求一致帧达标；多帧分数标准差超限一律 false。
   */
  function frameConsensus(input: {
    policy: FramePolicy
    frameCount: number
    consistentFrames: number
    scoreStd: number | null
  }): boolean {
    const { policy } = input
    if (policy.mode === 'off') return true

    const stable = input.scoreStd === null || input.scoreStd <= config.burstMaxScoreStd
    if (policy.mode === 'required') {
      return input.frameCount >= policy.minFrames
        && input.consistentFrames >= policy.minConsistent
        && stable
    }

    if (input.frameCount <= 1) return true
    return input.consistentFrames >= Math.min(policy.minConsistent, input.frameCount) && stable
  }

  /**
   * IR 请求的“计划”：在验票之后、消费 jti 之前把 body 解析完。
   * required 下缺图/无 provider 属于请求前置条件不满足，直接 400/503，
   * 不浪费一次性票据，也不调用引擎。
   */
  interface IrPlan {
    level: FaceSecurityLevel
    irMode: FaceIrMode
    rgbMime: string
    /** 解码后的 IR 图；null 表示本次请求没有可用的 IR */
    irImage: Buffer | null
    providerConfigured: boolean
  }

  interface IrOutcome {
    attempted: boolean
    passed: boolean
    skipped: boolean
    score: number | null
    reason: string | null
    provider?: string
  }

  function planIr(ticket: FaceTicketClaims, body: Record<string, unknown>, rgbMime: string): IrPlan {
    const level = faceSecurityLevelOf(ticket)
    const irMode = faceIrModeOf(ticket)
    const plan: IrPlan = {
      level,
      irMode,
      rgbMime,
      irImage: null,
      providerConfigured: irProvider.configured,
    }

    // off：完全不看 irImage，连格式都不校验；避免把“忽略”做成“悄悄处理”。
    if (irMode === 'off') return plan

    if (body.irImage !== undefined && body.irImage !== null && body.irImage !== '' && !hasUsableImage(body.irImage)) {
      throw new HttpError(400, 'invalid_ir_image', 'irImage 必须是图片字符串')
    }

    if (!hasUsableImage(body.irImage)) {
      if (irMode === 'required') {
        throw new HttpError(400, 'ir_required', 'IR 模式为 required 时必须提供 irImage')
      }
      return plan
    }

    if (!irProvider.configured && irMode === 'required') {
      throw new HttpError(503, 'ir_liveness_unavailable', 'IR 活体服务未配置', 5)
    }

    // 即使 optional + provider 未配置，也把图解码出来：让请求指纹绑定 IR 图，
    // 避免“同一票据换一张 IR 图”复用缓存回执。是否真正调用 provider 由 runIr 决定。
    plan.irImage = decodeIrImage(body.irImage, config.maxImageBytes).image
    return plan
  }

  /** IR 未执行时的默认结果：required 记为“未通过且未跳过”，optional 记为“跳过” */
  function irNotAttempted(plan: IrPlan): IrOutcome {
    return {
      attempted: false,
      passed: false,
      skipped: plan.irMode === 'optional',
      score: null,
      reason: plan.irMode === 'off' ? null : 'not_attempted',
    }
  }

  /**
   * 真正调用 IR provider。
   * - required：provider 不可用/超时/5xx 一律 503 ir_liveness_unavailable（fail-closed）；
   * - optional：provider 不可用/失败只标记 irSkipped，不把用户挡在门外；
   * - 两者：IR 明确不通过都由调用方当失败处理（不放行）。
   */
  async function runIr(plan: IrPlan, rgb: Buffer, ctx: RequestContext): Promise<IrOutcome> {
    const { irImage } = plan
    if (!irImage) return irNotAttempted(plan)
    if (!plan.providerConfigured) {
      return { attempted: false, passed: false, skipped: true, score: null, reason: 'ir_provider_not_configured' }
    }

    try {
      const result = await irProvider.check({ rgb, ir: irImage, mime: plan.rgbMime })
      return {
        attempted: true,
        passed: result.passed,
        skipped: false,
        score: result.score,
        reason: result.reason,
        ...(result.provider ? { provider: result.provider } : {}),
      }
    } catch (err) {
      const code = err instanceof IrLivenessError ? err.code : 'ir_error'
      if (plan.irMode === 'required') {
        log('error', 'face.ir.unavailable', { requestId: ctx.requestId, code })
        throw new HttpError(503, 'ir_liveness_unavailable', 'IR 活体服务暂时不可用', 5)
      }
      log('warn', 'face.ir.skipped', { requestId: ctx.requestId, code })
      return { attempted: true, passed: false, skipped: true, score: null, reason: code }
    }
  }

  /** 审计只记录 IR 结论/分数/原因，绝不记录图像或 base64 */
  function irAuditMeta(plan: IrPlan, outcome: IrOutcome) {
    return {
      level: plan.level,
      irMode: plan.irMode,
      irLiveness: plan.irMode === 'off' ? null : outcome.passed,
      irSkipped: plan.irMode === 'off' ? null : outcome.skipped,
      irAttempted: outcome.attempted,
      irScore: outcome.score === null ? null : Number(outcome.score.toFixed(4)),
      irReason: outcome.reason,
      irProvider: outcome.provider ?? null,
    }
  }

  /** 回执 claim：level/irMode 总是带上（控制面会与设备当前 meta 比对）；IR 字段仅非 off 时出现 */
  function irReceiptClaims(plan: IrPlan, outcome: IrOutcome) {
    const base = { level: plan.level, irMode: plan.irMode }
    if (plan.irMode === 'off') return base
    return { ...base, irLiveness: outcome.passed, irSkipped: outcome.skipped }
  }

  /**
   * IR 是否允许继续通行：
   * - off：不看 IR；
   * - required：必须 passed（skipped 不允许）；
   * - optional：passed 或（provider 不可用/未配置导致的）skipped 都允许，
   *   但“IR 明确不通过”不允许。
   */
  function irAllowsPass(plan: IrPlan, outcome: IrOutcome) {
    if (plan.irMode === 'off') return true
    if (outcome.passed) return true
    return plan.irMode === 'optional' && outcome.skipped
  }

  /** identify 只在 L1 允许；回执仍带上 level/irMode，便于控制面做一致性校验 */
  function identifySecurityClaims(ticket: FaceTicketClaims) {
    return { level: faceSecurityLevelOf(ticket), irMode: faceIrModeOf(ticket) }
  }

  /** 只验票 + 限速；jti 的消费推迟到读完 body、算出请求指纹之后 */
  function requireTicket(req: IncomingMessage, purpose: FacePurpose) {
    const ticket = ticketFromRequest(req, config.ticketPublicKey, config.ticketKid ?? undefined)
    if (ticket.purpose !== purpose) {
      throw new HttpError(401, 'invalid_ticket', '人脸票据用途不匹配')
    }

    const limitKey = ticket.purpose === 'identify' ? `identify:${ticket.group}` : `sub:${ticket.sub}`
    const subjectLimit = limiter.consume(limitKey, config.rateLimitPerMinute, config.rateLimitPerMinute / 60)
    if (!subjectLimit.allowed) {
      throw new HttpError(429, 'rate_limited', '请求过于频繁', subjectLimit.retryAfterSec)
    }
    return ticket
  }

  /**
   * 请求指纹：同一 jti 只对「同一用途 + 同一组帧」幂等，换帧/换顺序即视为重放。
   * 每帧写入长度前缀，避免不同帧拼接后哈希碰撞；IR 图也纳入指纹，
   * 同一票据下“换一张 IR 图重试”不能复用原回执。
   */
  function requestHash(purpose: FacePurpose, images: Buffer[], irImage?: Buffer | null) {
    const hash = createHash('sha256').update(`${purpose}:${images.length}:`, 'utf8')
    for (const image of images) {
      hash.update(String(image.length)).update(':', 'utf8').update(image)
    }
    if (irImage) hash.update(':ir:', 'utf8').update(irImage)
    return hash.digest('hex')
  }

  interface CachedReceipt {
    receipt: string
    httpStatus: number
  }

  /**
   * 幂等入口：命中缓存直接返回上次的回执；同 jti 换图返回 409；
   * 都没命中才真正消费 jti（不退票、ticket_uses 仍是一次性）。
   */
  function admitRequest(ticket: FaceTicketClaims, hash: string): CachedReceipt | null {
    const now = Math.floor(Date.now() / 1000)
    const existing = store.getReceipt(ticket.jti)

    if (existing && existing.expires_at > now) {
      if (existing.request_hash !== hash) {
        throw new HttpError(409, 'ticket_reused', '人脸票据已被使用')
      }
      return { receipt: existing.receipt, httpStatus: existing.http_status }
    }

    if (!store.consumeTicket(ticket.jti, ticket.purpose, ticket.exp)) {
      // 并发同图重传：另一个请求可能刚消费完 jti 并写好了缓存
      const raced = store.getReceipt(ticket.jti)
      if (raced && raced.expires_at > now && raced.request_hash === hash) {
        return { receipt: raced.receipt, httpStatus: raced.http_status }
      }
      throw new HttpError(409, 'ticket_reused', '人脸票据已被使用')
    }
    return null
  }

  function auditReplay(action: FacePurpose, ticket: FaceTicketClaims) {
    store.audit({
      subjectId: action === 'identify' ? null : ticket.sub,
      action,
      outcome: 'receipt_replayed',
      deviceRef: ticket.dev,
      ticketJti: ticket.jti,
    })
  }

  function sendCachedReceipt(ctx: RequestContext, cached: CachedReceipt) {
    sendJson(ctx.res, cached.httpStatus, { ok: true, receipt: cached.receipt }, ctx.requestId)
  }

  function cacheReceipt(ticket: FaceTicketClaims, hash: string, receipt: string, httpStatus: number) {
    // 票据本身过期后终端也换不到新回执了，缓存比票据多留 5 分钟即可。
    store.putReceipt({
      jti: ticket.jti,
      requestHash: hash,
      receipt,
      httpStatus,
      expiresAt: ticket.exp + 300,
    })
  }

  /** 质量门：引擎明确判不合格时直接 422；旧引擎没返回 quality 时跳过 */
  function assertQuality(analysis: AnalyzeResult, ticket: FaceTicketClaims, action: FacePurpose) {
    if (!analysis.quality || analysis.quality.passed) return

    store.audit({
      subjectId: action === 'identify' ? null : ticket.sub,
      action,
      outcome: 'quality_failed',
      deviceRef: ticket.dev,
      ticketJti: ticket.jti,
      meta: { qualityScore: analysis.quality.score, model: analysis.model },
    })
    throw new HttpError(422, 'quality_failed', '人脸图像质量不合格，请重新采集')
  }

  /**
   * 模型/维度不一致必须 fail-loud：静默 no_match 会让所有人以为“脸不对”，
   * 实际是引擎升级或模板迁移没做完。
   */
  function assertModelCompatible(
    action: FacePurpose,
    ticket: FaceTicketClaims,
    analysis: AnalyzeResult,
    template: { model: string, dim: number },
    extraMeta: Record<string, unknown> = {},
  ) {
    if (template.model === analysis.model && template.dim === analysis.dim) return

    store.audit({
      subjectId: action === 'identify' ? null : ticket.sub,
      action,
      outcome: 'engine_model_mismatch',
      deviceRef: ticket.dev,
      ticketJti: ticket.jti,
      meta: {
        templateModel: template.model,
        engineModel: analysis.model,
        templateDim: template.dim,
        engineDim: analysis.dim,
        ...extraMeta,
      },
    })
    throw new HttpError(503, 'engine_model_mismatch', '人脸模型与已登记模板不一致，请重新登记或恢复原引擎')
  }

  function requireAdmin(req: IncomingMessage, purpose: FaceAdminPurpose): FaceAdminClaims {
    const token = authToken(req)
    if (!token) throw new HttpError(401, 'missing_admin_token', '缺少管理凭据')

    let claims: FaceAdminClaims
    try {
      claims = verifyFaceAdminRequest(token, config.ticketPublicKey, { kid: config.ticketKid ?? undefined })
    } catch {
      throw new HttpError(401, 'invalid_admin_token', '管理凭据无效')
    }
    if (claims.purpose !== purpose) {
      throw new HttpError(403, 'forbidden', '管理凭据用途不匹配')
    }
    return claims
  }

  function receiptCommon(ticket: FaceTicketClaims) {
    const now = Math.floor(Date.now() / 1000)
    return {
      sub: ticket.sub,
      jti: ticket.jti,
      challenge: ticket.challenge,
      purpose: ticket.purpose,
      dev: ticket.dev,
      group: ticket.group,
      nonce: ticket.nonce,
      iat: now,
      exp: now + 60,
    }
  }

  async function handleEnroll(ctx: RequestContext) {
    const ticket = requireTicket(ctx.req, 'enroll')
    assertLivenessForTicket(ticket)
    const body = await readJson(ctx.req, config.maxBodyBytes)
    const policy = framePolicyOf(ticket)
    let frames: DecodedFrame[] | null = null
    const analyses: AnalyzeResult[] = []
    let plan: IrPlan | null = null
    let templateEmbedding: number[] | null = null

    try {
      frames = decodeFrames(body, config.maxImageBytes, maxFramesFor(policy))
      // required 帧数不足：在消费票据前失败，终端补帧后可用同一张票重试。
      assertEnoughFrames(policy, frames.length)
      assertFrameRequest(policy, frames)

      plan = planIr(ticket, body, frames[0]!.mime)
      const hash = requestHash('enroll', frames.map(frame => frame.image), plan.irImage)

      const cached = admitRequest(ticket, hash)
      if (cached) {
        auditReplay('enroll', ticket)
        sendCachedReceipt(ctx, cached)
        return
      }

      // 逐帧 analyze：质量/活体/模型/维度任一不合格都不落模板。
      for (const frame of frames) {
        const analysis = await provider.analyze({ image: frame.image, mime: frame.mime, purpose: 'enroll' })
        analyses.push(analysis)
        assertQuality(analysis, ticket, 'enroll')

        const first = analyses[0]!
        if (analysis.model !== first.model || analysis.dim !== first.dim) {
          store.audit({
            subjectId: ticket.sub,
            action: 'enroll',
            outcome: 'engine_model_mismatch',
            deviceRef: ticket.dev,
            ticketJti: ticket.jti,
            meta: {
              frameIndex: analyses.length - 1,
              firstModel: first.model,
              firstDim: first.dim,
              frameModel: analysis.model,
              frameDim: analysis.dim,
            },
          })
          throw new HttpError(503, 'engine_model_mismatch', '同一 burst 内各帧的人脸模型或维度不一致')
        }

        if (config.livenessRequired && !analysis.liveness.passed) {
          store.audit({
            subjectId: ticket.sub,
            action: 'enroll',
            outcome: 'liveness_failed',
            deviceRef: ticket.dev,
            ticketJti: ticket.jti,
            meta: {
              liveness: analysis.liveness.score,
              frameIndex: analyses.length - 1,
              frameCount: frames.length,
              ...irAuditMeta(plan, irNotAttempted(plan)),
            },
          })
          throw new HttpError(422, 'liveness_failed', '活体检测未通过，请重新采集')
        }
      }

      const first = analyses[0]!
      // IR 只用第一帧作为 RGB 参考；多帧下不重复调用外部 IR provider。
      const ir = await runIr(plan, frames[0]!.image, ctx)
      if (!irAllowsPass(plan, ir)) {
        // optional 里“IR 明确不通过”同样视为失败；只有“不可用/未配置”才允许跳过。
        store.audit({
          subjectId: ticket.sub,
          action: 'enroll',
          outcome: 'liveness_failed',
          deviceRef: ticket.dev,
          ticketJti: ticket.jti,
          meta: { liveness: first.liveness.score, ...irAuditMeta(plan, ir) },
        })
        throw new HttpError(422, 'liveness_failed', 'IR 活体检测未通过，请重新采集')
      }

      // 模板不是无脑平均：先算帧间两两一致度，离群帧不参与模板。
      // 这是登记一致性检查，不是身份验证；它防止把两个人的脸平均进同一个模板。
      const frameCount = frames.length
      let consistentFrames = 1
      let consensus = true
      if (policy.mode === 'off' || frameCount <= 1) {
        templateEmbedding = analyses[0]!.embedding
      } else {
        const pair = pairwiseConsistentFrames(analyses.map(analysis => analysis.embedding))
        consistentFrames = pair.consistent
        const enough = consistentFrames >= Math.min(policy.minConsistent, frameCount)
        consensus = enough && (policy.mode !== 'required' || frameCount >= policy.minFrames)
        if (!consensus) {
          store.audit({
            subjectId: ticket.sub,
            action: 'enroll',
            outcome: 'inconsistent_frames',
            deviceRef: ticket.dev,
            ticketJti: ticket.jti,
            meta: {
              frameMode: policy.mode,
              frameCount,
              consistentFrames,
              minConsistent: policy.minConsistent,
              pairwiseThreshold: config.burstMinPairwise,
              frameFlags: pair.flags,
            },
          })
          throw new HttpError(422, 'inconsistent_frames', '多帧登记的人脸不一致，请同一个人重新采集')
        }
        const selected = analyses.filter((_, index) => pair.flags[index])
        templateEmbedding = meanNormalizedEmbedding(
          selected.map(analysis => analysis.embedding),
          first.dim,
        )
      }

      const existing = store.getTemplate(ticket.sub)
      const templateVersion = nextTemplateVersion(existing?.template_version)
      const encrypted = encryptTemplate({
        v: 1,
        dim: first.dim,
        embedding: templateEmbedding,
        model: first.model,
        createdAt: new Date().toISOString(),
      }, keks[0]!)

      store.upsertTemplate({
        subjectId: ticket.sub,
        groupId: ticket.group ?? config.defaultGroup,
        templateVersion,
        model: first.model,
        dim: first.dim,
        keyWrapped: encrypted.keyWrapped,
        ciphertext: encrypted.ciphertext,
      })

      store.audit({
        subjectId: ticket.sub,
        action: 'enroll',
        outcome: 'enrolled',
        deviceRef: ticket.dev,
        ticketJti: ticket.jti,
        meta: {
          model: first.model,
          dim: first.dim,
          templateVersion,
          liveness: first.liveness.score,
          modelFamily: first.modelFamily ?? null,
          engineVersion: first.engineVersion ?? null,
          quality: first.quality ?? null,
          frameMode: policy.mode,
          frameCount,
          consistentFrames,
          consensus,
          minFrames: policy.minFrames,
          minConsistent: policy.minConsistent,
          ...irAuditMeta(plan, ir),
        },
      })

      const receipt = issueFaceResult({
        ...receiptCommon(ticket),
        outcome: 'enrolled',
        liveness: analyses.every(analysis => analysis.liveness.passed),
        ...irReceiptClaims(plan, ir),
        frameCount,
        consistentFrames,
        consensus,
        templateVersion,
        model: first.model,
      }, config.resultPrivateKey, config.resultKid ?? undefined)

      cacheReceipt(ticket, hash, receipt, 201)
      sendJson(ctx.res, 201, { ok: true, receipt }, ctx.requestId)
    } finally {
      destroyFrames(frames)
      plan?.irImage?.fill(0)
      for (const analysis of analyses) analysis.embedding.fill(0)
      templateEmbedding?.fill(0)
    }
  }

  async function handleVerify(ctx: RequestContext) {
    const ticket = requireTicket(ctx.req, 'verify')
    assertLivenessForTicket(ticket)
    const body = await readJson(ctx.req, config.maxBodyBytes)
    const policy = framePolicyOf(ticket)
    let frames: DecodedFrame[] | null = null
    const analyses: AnalyzeResult[] = []
    let plan: IrPlan | null = null

    try {
      frames = decodeFrames(body, config.maxImageBytes, maxFramesFor(policy))
      // required 帧数不足：在消费票据前失败，补帧后可用同一张票重试。
      assertEnoughFrames(policy, frames.length)
      assertFrameRequest(policy, frames)

      plan = planIr(ticket, body, frames[0]!.mime)
      const hash = requestHash('verify', frames.map(frame => frame.image), plan.irImage)

      const cached = admitRequest(ticket, hash)
      if (cached) {
        auditReplay('verify', ticket)
        sendCachedReceipt(ctx, cached)
        return
      }

      const template = store.getTemplate(ticket.sub)
      if (!template || template.status !== 'active') {
        store.audit({ subjectId: ticket.sub, action: 'verify', outcome: 'no_template', deviceRef: ticket.dev, ticketJti: ticket.jti })
        throw new HttpError(409, 'subject_not_enrolled', '该人员尚未录入人脸')
      }

      // 逐帧 analyze/quality；活体任一阵失败即判 no_match，不再继续烧引擎调用。
      let livenessFailed = false
      for (const frame of frames) {
        const analysis = await provider.analyze({ image: frame.image, mime: frame.mime, purpose: 'verify' })
        analyses.push(analysis)
        assertQuality(analysis, ticket, 'verify')
        assertModelCompatible('verify', ticket, analysis, template)
        if (config.livenessRequired && !analysis.liveness.passed) {
          livenessFailed = true
          break
        }
      }

      const frameCount = frames.length
      // RGB 活体失败时不再调用 IR：结论已定，避免多打一次外部 provider。
      let ir = irNotAttempted(plan)
      if (!livenessFailed) ir = await runIr(plan, frames[0]!.image, ctx)
      const irOk = irAllowsPass(plan, ir)

      // 活体/IR 失败直接判不通过；仍然签回执，控制面据此拒绝，终端不需要理解分数。
      if (livenessFailed || !irOk) {
        const last = analyses[analyses.length - 1]!
        store.markAttempt(ticket.sub, false)
        store.audit({
          subjectId: ticket.sub,
          action: 'verify',
          outcome: 'liveness_failed',
          deviceRef: ticket.dev,
          ticketJti: ticket.jti,
          meta: {
            liveness: last.liveness.score,
            frameMode: policy.mode,
            frameCount,
            consistentFrames: 0,
            consensus: false,
            ...irAuditMeta(plan, ir),
          },
        })

        const receipt = issueFaceResult({
          ...receiptCommon(ticket),
          outcome: 'no_match',
          liveness: !livenessFailed,
          ...irReceiptClaims(plan, ir),
          frameCount,
          consistentFrames: 0,
          consensus: false,
          templateVersion: template.template_version,
          model: template.model,
        }, config.resultPrivateKey, config.resultKid ?? undefined)

        cacheReceipt(ticket, hash, receipt, 200)
        sendJson(ctx.res, 200, { ok: true, receipt }, ctx.requestId)
        return
      }

      let decrypted: ReturnType<typeof decryptTemplate> | undefined
      const scores: number[] = []

      try {
        decrypted = decryptTemplate(template.key_wrapped, template.template_ciphertext, keks)

        // 元数据（model/dim）已比对过；这里再校验密文内部 dim，防止元数据被单独篡改。
        const dim = analyses[0]!.dim
        if (decrypted.payload.dim !== dim) {
          throw new TemplateCryptoError('bad_template', '模板密文维度与元数据不一致')
        }
        for (const analysis of analyses) {
          scores.push(cosineSimilarity(decrypted.payload.embedding, analysis.embedding))
        }
      } finally {
        decrypted?.payload.embedding.fill(0)
      }

      const consistentFrames = scores.filter(score => score >= config.matchThreshold).length
      const std = scores.length > 1 ? scoreStdDev(scores) : null
      const consensus = frameConsensus({ policy, frameCount, consistentFrames, scoreStd: std })

      // off/单帧保持旧行为（只看这一帧）；多帧由“一致帧 + 分数稳定”的共识决定。
      const singleDecision = policy.mode === 'off' || frameCount <= 1
      const thresholdMatched = singleDecision
        ? decideMatch(scores[0] ?? -1, config.matchThreshold)
        : consistentFrames >= Math.min(policy.minConsistent, frameCount)
      const verified = consensus && thresholdMatched
      const meanScore = scores.length > 0
        ? scores.reduce((total, score) => total + score, 0) / scores.length
        : -1

      store.markAttempt(ticket.sub, verified)
      store.audit({
        subjectId: ticket.sub,
        action: 'verify',
        outcome: verified ? 'match' : 'no_match',
        deviceRef: ticket.dev,
        ticketJti: ticket.jti,
        meta: {
          score: Number((singleDecision ? (scores[0] ?? -1) : meanScore).toFixed(4)),
          meanScore: Number(meanScore.toFixed(4)),
          scoreStd: std === null ? null : Number(std.toFixed(4)),
          threshold: config.matchThreshold,
          frameMode: policy.mode,
          frameCount,
          consistentFrames,
          consensus,
          minFrames: policy.minFrames,
          minConsistent: policy.minConsistent,
          model: template.model,
          liveness: analyses[0]!.liveness.score,
          quality: analyses[0]!.quality ?? null,
          ...irAuditMeta(plan, ir),
        },
      })

      const receipt = issueFaceResult({
        ...receiptCommon(ticket),
        outcome: verified ? 'match' : 'no_match',
        liveness: true,
        ...irReceiptClaims(plan, ir),
        frameCount,
        consistentFrames,
        consensus,
        templateVersion: template.template_version,
        model: template.model,
      }, config.resultPrivateKey, config.resultKid ?? undefined)

      // 只回执，不回分数；终端把 receipt 原样交给控制面。
      cacheReceipt(ticket, hash, receipt, 200)
      sendJson(ctx.res, 200, { ok: true, receipt }, ctx.requestId)
    } finally {
      destroyFrames(frames)
      plan?.irImage?.fill(0)
      for (const analysis of analyses) analysis.embedding.fill(0)
    }
  }

  async function handleIdentify(ctx: RequestContext) {
    if (!config.identifyEnabled) {
      throw new HttpError(403, 'identify_disabled', '1:N 识别未启用')
    }

    const ticket = requireTicket(ctx.req, 'identify')

    // L2 必须用卡/PIN + 1:1；控制面本不应签发 L2 的 identify 票据，
    // 这里再做一次兜底，防止旧票据/控制面回滚绕过 1:N 关闭策略。
    if (faceSecurityLevelOf(ticket) === 'L2') {
      store.audit({
        subjectId: null,
        action: 'identify',
        outcome: 'l2_identify_disabled',
        deviceRef: ticket.dev,
        ticketJti: ticket.jti,
        meta: { level: 'L2', irMode: faceIrModeOf(ticket) },
      })
      throw new HttpError(403, 'l2_identify_disabled', 'L2 设备不允许 1:N 识别，请使用卡/PIN + 1:1 核验')
    }

    const group = ticket.group ?? config.defaultGroup

    if (config.identifyGroups.length > 0 && !config.identifyGroups.includes(group)) {
      throw new HttpError(403, 'identify_group_disabled', '该分组未开启 1:N 识别')
    }

    const body = await readJson(ctx.req, config.maxBodyBytes)
    const policy = framePolicyOf(ticket)
    let frames: DecodedFrame[] | null = null
    const analyses: AnalyzeResult[] = []
    const decryptedCandidates: Array<{
      sub: string
      templateVersion: number
      model: string
      embedding: number[]
    }> = []

    try {
      frames = decodeFrames(body, config.maxImageBytes, maxFramesFor(policy))
      // required 帧数不足：在消费票据前失败，补帧后可用同一张票重试。
      assertEnoughFrames(policy, frames.length)
      assertFrameRequest(policy, frames)

      // identify 本身不走 IR（L2 已拒绝），但指纹仍覆盖请求里出现的 IR 图，
      // 避免同一张票“换 IR 图”复用上一份回执。
      const irFingerprint = hasUsableImage(body.irImage)
        ? Buffer.from(String(body.irImage).trim(), 'utf8')
        : null
      const hash = requestHash('identify', frames.map(frame => frame.image), irFingerprint)

      const cached = admitRequest(ticket, hash)
      if (cached) {
        auditReplay('identify', ticket)
        sendCachedReceipt(ctx, cached)
        return
      }

      const total = store.countTemplatesByGroup(group)
      if (total > config.identifyMaxTemplates) {
        throw new HttpError(503, 'group_too_large', '该分组模板数量超过 1:N 上限，请改用 1:1')
      }

      // 先做模型兼容性检查：分组里混入旧模型模板时，1:N 的结果不可信，必须显式报错。
      const candidates = store.listTemplatesByGroup(group, config.identifyMaxTemplates)
      const first = { model: '', dim: 0 }
      let livenessFailed = false

      for (const frame of frames) {
        const analysis = await provider.analyze({ image: frame.image, mime: frame.mime, purpose: 'identify' })
        analyses.push(analysis)
        assertQuality(analysis, ticket, 'identify')

        if (analyses.length === 1) {
          first.model = analysis.model
          first.dim = analysis.dim
        } else if (analysis.model !== first.model || analysis.dim !== first.dim) {
          throw new HttpError(503, 'engine_model_mismatch', '同一 burst 内各帧的人脸模型或维度不一致')
        }

        const mismatched = candidates.filter(
          template => template.model !== analysis.model || template.dim !== analysis.dim,
        )
        if (mismatched.length > 0) {
          assertModelCompatible('identify', ticket, analysis, mismatched[0]!, {
            group,
            groupSize: total,
            mismatchedTemplates: mismatched.length,
            templateModels: [...new Set(mismatched.map(template => template.model))].slice(0, 3),
          })
        }

        if (config.livenessRequired && !analysis.liveness.passed) {
          livenessFailed = true
          break
        }
      }

      const frameCount = frames.length

      if (livenessFailed) {
        const last = analyses[analyses.length - 1]!
        store.audit({
          subjectId: null,
          action: 'identify',
          outcome: 'liveness_failed',
          deviceRef: ticket.dev,
          ticketJti: ticket.jti,
          meta: {
            group,
            liveness: last.liveness.score,
            frameMode: policy.mode,
            frameCount,
            consistentFrames: 0,
            consensus: false,
          },
        })

        const receipt = issueFaceResult({
          ...receiptCommon(ticket),
          outcome: 'no_match',
          liveness: false,
          ...identifySecurityClaims(ticket),
          matches: [],
          frameCount,
          consistentFrames: 0,
          consensus: false,
        }, config.resultPrivateKey, config.resultKid ?? undefined)

        cacheReceipt(ticket, hash, receipt, 200)
        sendJson(ctx.res, 200, { ok: true, receipt }, ctx.requestId)
        return
      }

      // 候选模板解密一次，供每一帧复用；单个坏模板不能拖垮整组识别。
      for (const template of candidates) {
        let decrypted: ReturnType<typeof decryptTemplate> | undefined
        try {
          decrypted = decryptTemplate(template.key_wrapped, template.template_ciphertext, keks)
          if (decrypted.payload.dim !== first.dim) {
            throw new TemplateCryptoError('bad_template', '模板密文维度与元数据不一致')
          }
          decryptedCandidates.push({
            sub: template.subject_id,
            templateVersion: template.template_version,
            model: template.model,
            embedding: decrypted.payload.embedding,
          })
        } catch (err) {
          decrypted?.payload.embedding.fill(0)
          if (!(err instanceof TemplateCryptoError)) throw err
          // 记录 subject_id 便于运维修复/重登记
          log('warn', 'face.identify.template_error', {
            requestId: ctx.requestId,
            subjectId: template.subject_id,
            code: err.code,
          })
        }
      }

      // 每帧对每个 subject 取最好候选，再按帧聚合（mean 为主排序，max 为平手补充）。
      const bySubject = new Map<string, {
        sub: string
        templateVersion: number
        model: string
        scores: number[]
      }>()
      for (const candidate of decryptedCandidates) {
        if (bySubject.has(candidate.sub)) continue
        bySubject.set(candidate.sub, {
          sub: candidate.sub,
          templateVersion: candidate.templateVersion,
          model: candidate.model,
          scores: [],
        })
      }

      for (const analysis of analyses) {
        const frameBest = new Map<string, number>()
        for (const candidate of decryptedCandidates) {
          const score = cosineSimilarity(candidate.embedding, analysis.embedding)
          const previous = frameBest.get(candidate.sub)
          if (previous === undefined || score > previous) frameBest.set(candidate.sub, score)
        }
        for (const [sub, aggregate] of bySubject) {
          aggregate.scores.push(frameBest.get(sub) ?? 0)
        }
      }

      const ranked = [...bySubject.values()]
        .map(aggregate => {
          const meanScore = frameCount > 0
            ? aggregate.scores.reduce((totalScore, score) => totalScore + score, 0) / frameCount
            : 0
          const maxScore = aggregate.scores.length > 0 ? Math.max(...aggregate.scores) : 0
          const consistentFrames = aggregate.scores.filter(score => score >= config.identifyThreshold).length
          return {
            ...aggregate,
            meanScore,
            maxScore,
            consistentFrames,
            scoreStd: frameCount > 1 ? scoreStdDev(aggregate.scores) : null,
          }
        })
        .filter(item => item.maxScore >= config.identifyThreshold)
        .sort((a, b) => b.meanScore - a.meanScore || b.maxScore - a.maxScore)

      const livenessOk = !config.livenessRequired || analyses.every(analysis => analysis.liveness.passed)
      const top = ranked[0]
      const secondMean = ranked[1]?.meanScore ?? 0
      const margin = top ? top.meanScore - secondMean : 0
      const marginOk = ranked.length <= 1 || margin >= config.identifyMinMargin
      const consistentFrames = top?.consistentFrames ?? 0
      const consensus = frameConsensus({
        policy,
        frameCount,
        consistentFrames,
        scoreStd: top?.scoreStd ?? null,
      })
      const identified = livenessOk && marginOk && top !== undefined && consensus && top.maxScore >= config.identifyThreshold
      const best = identified ? top : undefined
      const matches = identified ? ranked.slice(0, config.identifyTopK) : []

      if (best) store.markAttempt(best.sub, true)

      store.audit({
        subjectId: best?.sub ?? null,
        action: 'identify',
        outcome: livenessOk ? (identified ? 'identified' : 'no_match') : 'liveness_failed',
        deviceRef: ticket.dev,
        ticketJti: ticket.jti,
        meta: {
          group,
          groupSize: total,
          candidates: matches.length,
          threshold: config.identifyThreshold,
          bestScore: best ? Number(best.maxScore.toFixed(4)) : null,
          meanScore: best ? Number(best.meanScore.toFixed(4)) : null,
          margin: Number(margin.toFixed(4)),
          marginThreshold: config.identifyMinMargin,
          marginOk,
          scoreStd: best?.scoreStd === null || best?.scoreStd === undefined
            ? null
            : Number(best.scoreStd.toFixed(4)),
          frameMode: policy.mode,
          frameCount,
          consistentFrames,
          consensus,
          minFrames: policy.minFrames,
          minConsistent: policy.minConsistent,
          model: best?.model ?? analyses[0]!.model,
          quality: analyses[0]!.quality ?? null,
        },
      })

      const receipt = issueFaceResult({
        ...receiptCommon(ticket),
        outcome: identified ? 'identified' : 'no_match',
        liveness: livenessOk,
        ...identifySecurityClaims(ticket),
        matches: matches.map(item => ({ sub: item.sub })),
        frameCount,
        consistentFrames,
        consensus,
        templateVersion: best?.templateVersion,
        model: best?.model ?? analyses[0]!.model,
      }, config.resultPrivateKey, config.resultKid ?? undefined)

      // 只返回回执；候选 subject 和分数都不直接以 JSON 暴露给终端。
      cacheReceipt(ticket, hash, receipt, 200)
      sendJson(ctx.res, 200, { ok: true, receipt }, ctx.requestId)
    } finally {
      destroyFrames(frames)
      for (const candidate of decryptedCandidates) candidate.embedding.fill(0)
      for (const analysis of analyses) analysis.embedding.fill(0)
    }
  }

  async function handleAdminDelete(ctx: RequestContext) {
    const claims = requireAdmin(ctx.req, 'admin_delete')
    if (!store.consumeTicket(claims.jti, claims.purpose, claims.exp)) {
      throw new HttpError(409, 'request_reused', '管理请求已被使用')
    }

    const existed = store.deleteTemplate(claims.sub)
    store.audit({
      subjectId: claims.sub,
      action: 'delete',
      outcome: existed ? 'deleted' : 'not_found',
      ticketJti: claims.jti,
    })

    const now = Math.floor(Date.now() / 1000)
    const receipt = issueFaceDeletionReceipt({
      sub: claims.sub,
      jti: claims.jti,
      outcome: 'deleted',
      iat: now,
      exp: now + 60,
    }, config.resultPrivateKey, config.resultKid ?? undefined)

    sendJson(ctx.res, 200, { ok: true, deleted: existed, receipt }, ctx.requestId)
  }

  function handleAdminStats(ctx: RequestContext) {
    requireAdmin(ctx.req, 'admin_stats')
    sendJson(ctx.res, 200, {
      ok: true,
      service: 'enevts-face-service',
      version: SERVICE_VERSION,
      provider: provider.name,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      stats: store.stats(),
    }, ctx.requestId)
  }

  return async function faceApp(req: IncomingMessage, res: ServerResponse) {
    const startedAtMs = Date.now()
    const requestId = readRequestId(req)
    const method = req.method ?? 'GET'
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    const ip = serviceIp(req, config.trustProxy)

    const ctx: RequestContext = { req, res, requestId, ip, method, path, startedAt: startedAtMs }
    let status = 500
    let code: string | undefined

    try {
      const ipLimit = limiter.consume(`ip:${ip}`, config.rateLimitPerIpPerMinute, config.rateLimitPerIpPerMinute / 60)
      if (!ipLimit.allowed) {
        throw new HttpError(429, 'rate_limited', '请求过于频繁', ipLimit.retryAfterSec)
      }

      if (method === 'GET' && path === '/health') {
        status = 200
        sendJson(res, 200, {
          ok: true,
          service: 'enevts-face-service',
          version: SERVICE_VERSION,
          provider: provider.name,
          identifyEnabled: config.identifyEnabled,
          identifyGroups: config.identifyGroups,
          irLivenessConfigured: irProvider.configured,
          time: new Date().toISOString(),
        }, requestId)
        return
      }

      if (method === 'POST' && path === '/v1/enroll') {
        status = 201
        await handleEnroll(ctx)
        return
      }

      if (method === 'POST' && path === '/v1/verify') {
        status = 200
        await handleVerify(ctx)
        return
      }

      if (method === 'POST' && path === '/v1/identify') {
        status = 200
        await handleIdentify(ctx)
        return
      }

      if (method === 'POST' && path === '/v1/admin/delete') {
        status = 200
        await handleAdminDelete(ctx)
        return
      }

      if (method === 'GET' && path === '/v1/admin/stats') {
        status = 200
        handleAdminStats(ctx)
        return
      }

      throw new HttpError(404, 'not_found', '接口不存在')
    } catch (err) {
      const mapped = errorPayload(err)
      status = mapped.status
      code = mapped.code

      if (status >= 500) {
        log('error', 'face.request.error', {
          requestId,
          ip,
          method,
          path,
          code,
          message: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        })
      }

      if (!res.headersSent) {
        const headers: Record<string, string> = {}
        if (mapped.retryAfterSec) headers['retry-after'] = String(mapped.retryAfterSec)
        sendJson(res, status, { ok: false, error: { code, message: mapped.message } }, requestId, headers)
      }
    } finally {
      log('info', 'face.request', {
        requestId,
        ip,
        method,
        path,
        status,
        code,
        ms: Date.now() - startedAtMs,
      })
    }
  }
}
