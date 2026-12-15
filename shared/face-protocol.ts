/**
 * 控制面 ↔ 人脸服务之间的最小协议。
 *
 * 这里只放「两边都必须逐字节一致」的纯逻辑：JWS 签名/验签、票据与回执的
 * claim 校验、一次性登记码的哈希。不依赖 Nuxt、数据库或任何运行时全局，
 * 控制面（Nuxt）和人脸服务（独立 Node 进程）都直接引用同一份实现。
 *
 * 信任边界：
 * - 控制面持有 FACE_TICKET_PRIVATE_KEY，签发只含 subject_id 的短期票据；
 * - 人脸服务持有 FACE_TICKET_PUBLIC_KEY，只能验票，不能造票；
 * - 人脸服务持有 FACE_RESULT_PRIVATE_KEY，签回执；
 * - 控制面持有 FACE_RESULT_PUBLIC_KEY，只信回执，不信传输通道。
 */
import {
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto'

export const FACE_PROTOCOL_VERSION = 1

export const FACE_TICKET_ISSUER = 'enevts-control-plane'
export const FACE_TICKET_AUDIENCE = 'enevts-face-service'
export const FACE_ADMIN_AUDIENCE = 'enevts-face-admin'
export const FACE_RESULT_ISSUER = 'enevts-face-service'
export const FACE_RESULT_AUDIENCE = 'enevts-control-plane'

export const FACE_NIL_SUBJECT = '00000000-0000-0000-0000-000000000000'

export type FacePurpose = 'enroll' | 'verify' | 'identify'
export type FaceOutcome = 'enrolled' | 'match' | 'no_match' | 'identified'

/**
 * 设备安全等级。
 * L1 = RGB + RGB 静默活体 + 卡/PIN 兜底；L2 = 卡/PIN 必选、1:N 关闭（L2-Basic，不做 IR 活体）。
 * 旧票据/回执不带 level 时按 L1 解释。
 */
export const FACE_SECURITY_LEVELS = ['L1', 'L2'] as const
export type FaceSecurityLevel = (typeof FACE_SECURITY_LEVELS)[number]

/**
 * 多帧 burst/共识模式。
 * off = 单帧（兼容旧终端，忽略帧字段）；optional = 终端支持多帧时要求共识；
 * required = 必须多帧且达到帧数/一致帧/共识三项要求。
 * 旧票据/回执不带 frameMode 时按 off 解释。
 */
export const FACE_FRAME_MODES = ['off', 'optional', 'required'] as const
export type FaceFrameMode = (typeof FACE_FRAME_MODES)[number]
/** 业务侧习惯叫法；与 FaceFrameMode 等价 */
export type FrameMode = FaceFrameMode

export const FACE_DEFAULT_SECURITY_LEVEL: FaceSecurityLevel = 'L1'
export const FACE_DEFAULT_FRAME_MODE: FaceFrameMode = 'off'

/** burst 帧数下限/上限，和控制面 FACE_BURST_MIN_FRAMES 的范围保持一致 */
export const FACE_MIN_FRAMES_FLOOR = 2
export const FACE_MIN_FRAMES_CEIL = 12
/** 旧票据缺省值：单帧设备不会用到，仅用于展示/审计和签名补全 */
export const FACE_DEFAULT_BURST_MIN_FRAMES = 6
export const FACE_DEFAULT_BURST_MIN_CONSISTENT = 4
/** 回执帧数字段的上限，防止异常回执塞入超大整数 */
export const FACE_FRAME_COUNT_CEIL = 100

export function isFaceSecurityLevel(value: unknown): value is FaceSecurityLevel {
  return typeof value === 'string' && (FACE_SECURITY_LEVELS as readonly string[]).includes(value)
}

export function isFaceFrameMode(value: unknown): value is FaceFrameMode {
  return typeof value === 'string' && (FACE_FRAME_MODES as readonly string[]).includes(value)
}

/** 票据/回执 claim → 实际生效值；旧票据缺省按 L1，避免升级后把存量设备全部判为不一致 */
export function faceSecurityLevelOf(claims: { level?: FaceSecurityLevel }): FaceSecurityLevel {
  return claims.level ?? FACE_DEFAULT_SECURITY_LEVEL
}

/** 旧票据缺省 frameMode=off，按单帧兼容 */
export function faceFrameModeOf(claims: { frameMode?: FaceFrameMode }): FaceFrameMode {
  return claims.frameMode ?? FACE_DEFAULT_FRAME_MODE
}

export function faceMinFramesOf(claims: { minFrames?: number }): number {
  return claims.minFrames ?? FACE_DEFAULT_BURST_MIN_FRAMES
}

export function faceMinConsistentOf(claims: { minFrames?: number, minConsistent?: number }): number {
  return Math.min(claims.minConsistent ?? FACE_DEFAULT_BURST_MIN_CONSISTENT, faceMinFramesOf(claims))
}

/**
 * 回执的 burst/共识是否满足策略。
 * off 忽略帧字段；optional 只在 frameCount>1 时要求 consensus；
 * required 必须达到帧数、一致帧且 consensus=true。旧回执缺省 frameCount=0，
 * 因此 required 必然拒绝，off/optional 按单帧放行。
 */
export function isFrameConsensusSatisfied(input: {
  mode: FaceFrameMode
  minFrames: number
  minConsistent: number
  frameCount?: number
  consistentFrames?: number
  consensus?: boolean
}): boolean {
  if (input.mode === 'off') return true

  const frameCount = input.frameCount ?? 0
  const consistentFrames = input.consistentFrames ?? 0
  const consensus = input.consensus === true

  if (input.mode === 'optional') return frameCount <= 1 || consensus

  return frameCount >= input.minFrames
    && consistentFrames >= input.minConsistent
    && consensus
}

/** 1:N 命中的候选；只给控制面映射身份，不返回分数给终端 */
export interface FaceMatch {
  sub: string
}
export type FaceAdminPurpose = 'admin_delete' | 'admin_stats' | 'admin_config'

/** 控制面 admin_config 请求里携带的 1:N 配置；空 groups 表示不限制分组 */
export interface FaceIdentifyConfig {
  enabled: boolean
  groups: string[]
}

/** 白名单上限；控制在签名载荷体积和安全边界内（claims 整体上限 4KB） */
export const FACE_IDENTIFY_GROUPS_MAX = 32

export interface FaceTicketClaims {
  /** issuer，固定为控制面 */
  iss: string
  /** audience，固定为人脸服务 */
  aud: string
  /** subject_id；人脸服务只知道这个值 */
  sub: string
  /** 票据唯一 id，人脸服务消费后拒绝重放 */
  jti: string
  purpose: FacePurpose
  /** 控制面侧的 challenge id，回执原样带回 */
  challenge: string
  /** 设备 publicId，用于把票据绑定到发起设备 */
  dev: string
  /** 1:N 检索范围；verify/enroll 也可带，用于把模板归组 */
  group?: string
  /** 控制面生成的一次性 nonce，回执原样带回 */
  nonce: string
  /** 安全等级；控制面按 device.meta.securityLevel 签发，旧票据缺省按 L1 */
  level?: FaceSecurityLevel
  /** 多帧 burst/共识模式；控制面按 device.meta.frameMode 签发，旧票据缺省按 off */
  frameMode?: FaceFrameMode
  /** 要求的最少帧数；仅 frameMode=required 时强制，旧票据缺省按单帧 */
  minFrames?: number
  /** 要求的最少一致帧数；不得大于 minFrames */
  minConsistent?: number
  iat: number
  exp: number
  /** 协议版本 */
  v: number
}

export interface FaceAdminClaims {
  iss: string
  aud: string
  /** subject_id（删除时）、'stats'（读统计）或 'config'（1:N 配置） */
  sub: string
  jti: string
  purpose: FaceAdminPurpose
  /** 仅 admin_config 携带：期望的 1:N 开关与白名单 */
  identify?: FaceIdentifyConfig
  iat: number
  exp: number
  v: number
}

export interface FaceResultClaims {
  iss: string
  aud: string
  sub: string
  /** 对应票据的 jti；把回执和这一次票据绑定 */
  jti: string
  challenge: string
  purpose: FacePurpose
  dev: string
  group?: string
  nonce: string
  outcome: FaceOutcome
  liveness: boolean
  /** 回执沿用票据的安全等级；缺省按 L1 */
  level?: FaceSecurityLevel
  /** 本次采集的总帧数；旧回执缺省视为单帧（0） */
  frameCount?: number
  /** 通过一致性的帧数；不得大于 frameCount */
  consistentFrames?: number
  /** 多帧共识是否通过；required 必须为 true，optional 在多帧时必须为 true */
  consensus?: boolean
  /** 1:N 命中候选（最多 5 个）；1:1 不使用 */
  matches?: FaceMatch[]
  templateVersion?: number
  model?: string
  iat: number
  exp: number
  v: number
}

export interface FaceDeletionReceiptClaims {
  iss: string
  aud: string
  sub: string
  /** 对应管理请求的 jti，防止回执被挪用 */
  jti: string
  outcome: 'deleted'
  iat: number
  exp: number
  v: number
}

export class FaceProtocolError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'FaceProtocolError'
    this.code = code
  }
}

const TOKEN_RE = /^[A-Za-z0-9_-]+$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const GROUP_RE = /^[A-Za-z0-9_.:-]{1,64}$/
const MAX_TOKEN_LENGTH = 8192
const MAX_CLAIMS_BYTES = 4096

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function requireString(value: unknown, field: string, min: number, max: number) {
  if (typeof value !== 'string') {
    throw new FaceProtocolError('bad_claims', `${field} 必须是字符串`)
  }
  const text = value.trim()
  if (text.length < min || text.length > max) {
    throw new FaceProtocolError('bad_claims', `${field} 长度必须在 ${min}-${max} 之间`)
  }
  return text
}

function requireInt(value: unknown, field: string) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new FaceProtocolError('bad_claims', `${field} 必须是整数`)
  }
  return value
}

function requireTokenString(value: unknown, field: string, min: number, max: number) {
  const text = requireString(value, field, min, max)
  if (!TOKEN_RE.test(text)) {
    throw new FaceProtocolError('bad_claims', `${field} 含有非法字符`)
  }
  return text
}

export function b64urlEncode(value: Buffer | string) {
  return (typeof value === 'string' ? Buffer.from(value, 'utf8') : value).toString('base64url')
}

export function b64urlDecode(value: string) {
  // 兼容标准 base64（+ / =）和带换行的 PEM 外层；内部仍按 base64url 处理
  const normalized = value
    .trim()
    .replace(/\s+/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')

  if (!TOKEN_RE.test(normalized)) {
    throw new FaceProtocolError('malformed', 'base64url 段含有非法字符')
  }
  return Buffer.from(normalized, 'base64url')
}

/** 从环境变量加载 Ed25519 私钥：支持 PEM 或 base64url(PKCS#8 DER) */
export function loadFacePrivateKey(value: string, field = 'private key'): KeyObject {
  const text = value.trim()
  if (!text) throw new FaceProtocolError('bad_key', `${field} 未设置`)

  let key: KeyObject
  try {
    key = text.includes('BEGIN')
      ? createPrivateKey(text)
      : createPrivateKey({ key: b64urlDecode(text), format: 'der', type: 'pkcs8' })
  } catch {
    throw new FaceProtocolError('bad_key', `${field} 不是有效的 Ed25519 私钥`)
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new FaceProtocolError('bad_key', `${field} 必须是 Ed25519 密钥`)
  }
  return key
}

/** 从环境变量加载 Ed25519 公钥：支持 PEM 或 base64url(SPKI DER) */
export function loadFacePublicKey(value: string, field = 'public key'): KeyObject {
  const text = value.trim()
  if (!text) throw new FaceProtocolError('bad_key', `${field} 未设置`)

  let key: KeyObject
  try {
    key = text.includes('BEGIN')
      ? createPublicKey(text)
      : createPublicKey({ key: b64urlDecode(text), format: 'der', type: 'spki' })
  } catch {
    throw new FaceProtocolError('bad_key', `${field} 不是有效的 Ed25519 公钥`)
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new FaceProtocolError('bad_key', `${field} 必须是 Ed25519 密钥`)
  }
  return key
}

/** 生成一对 Ed25519 密钥，输出可直接写进环境变量的 base64url(DER) */
export function generateFaceKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
  }
}

/**
 * 签发紧凑 JWS（EdDSA）。
 * 只用于内部协议，不接受调用方自定义 header，避免 alg 混淆。
 */
export function signJws(
  claims: Record<string, unknown>,
  privateKey: KeyObject,
  kid?: string,
): string {
  const header: Record<string, string> = { alg: 'EdDSA', typ: 'JWT' }
  if (kid) header.kid = kid

  const payload = JSON.stringify(claims)
  if (Buffer.byteLength(payload, 'utf8') > MAX_CLAIMS_BYTES) {
    throw new FaceProtocolError('claims_too_large', 'claims 过大')
  }

  const signingInput = `${b64urlEncode(JSON.stringify(header))}.${b64urlEncode(payload)}`
  const signature = cryptoSign(null, Buffer.from(signingInput, 'ascii'), privateKey)
  return `${signingInput}.${b64urlEncode(signature)}`
}

export interface JwsVerifyOptions {
  issuer: string
  audience: string
  maxTtlSec: number
  clockToleranceSec?: number
  kid?: string
}

/**
 * 校验 JWS，并做 iss/aud/iat/exp/ttl 的通用检查。
 * 具体 claim 的结构由各 assert* 函数负责。
 */
export function verifyJws<T extends Record<string, unknown>>(
  token: string,
  publicKey: KeyObject,
  options: JwsVerifyOptions,
  nowSec = Math.floor(Date.now() / 1000),
): T {
  if (typeof token !== 'string' || token.length < 16 || token.length > MAX_TOKEN_LENGTH) {
    throw new FaceProtocolError('malformed', '票据格式无效')
  }

  const parts = token.split('.')
  if (parts.length !== 3) {
    throw new FaceProtocolError('malformed', '票据必须是 JWS 紧凑格式')
  }

  const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string]
  if (!encodedHeader || !encodedPayload || !encodedSignature) {
    throw new FaceProtocolError('malformed', '票据段为空')
  }

  let header: Record<string, unknown>
  let claims: Record<string, unknown>
  try {
    header = JSON.parse(b64urlDecode(encodedHeader).toString('utf8'))
    claims = JSON.parse(b64urlDecode(encodedPayload).toString('utf8'))
  } catch {
    throw new FaceProtocolError('malformed', '票据不是有效 JSON')
  }

  if (!isRecord(header) || header.alg !== 'EdDSA') {
    throw new FaceProtocolError('unsupported_alg', '只接受 EdDSA 票据')
  }
  if (options.kid && header.kid !== undefined && header.kid !== options.kid) {
    throw new FaceProtocolError('bad_kid', '票据 kid 不匹配')
  }

  const signature = b64urlDecode(encodedSignature)
  const signingInput = `${encodedHeader}.${encodedPayload}`
  if (!cryptoVerify(null, Buffer.from(signingInput, 'ascii'), publicKey, signature)) {
    throw new FaceProtocolError('bad_signature', '票据签名无效')
  }

  if (!isRecord(claims)) {
    throw new FaceProtocolError('bad_claims', 'claims 必须是对象')
  }

  if (claims.iss !== options.issuer) {
    throw new FaceProtocolError('bad_issuer', '票据签发方不匹配')
  }

  const audience = claims.aud
  const audienceOk = typeof audience === 'string'
    ? audience === options.audience
    : Array.isArray(audience) && audience.includes(options.audience)
  if (!audienceOk) {
    throw new FaceProtocolError('bad_audience', '票据接收方不匹配')
  }

  const iat = requireInt(claims.iat, 'iat')
  const exp = requireInt(claims.exp, 'exp')
  const tolerance = Math.max(0, options.clockToleranceSec ?? 30)

  if (exp <= iat) throw new FaceProtocolError('bad_claims', 'exp 必须大于 iat')
  if (exp - iat > options.maxTtlSec) {
    throw new FaceProtocolError('ttl_too_long', '票据有效期超过上限')
  }
  if (iat > nowSec + tolerance) throw new FaceProtocolError('not_yet_valid', '票据尚未生效')
  if (exp <= nowSec - tolerance) throw new FaceProtocolError('expired', '票据已过期')

  if (claims.v !== undefined && claims.v !== FACE_PROTOCOL_VERSION) {
    throw new FaceProtocolError('bad_version', '协议版本不匹配')
  }

  return claims as T
}

function assertGroup(value: unknown, required: boolean) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new FaceProtocolError('bad_claims', 'identify 必须带 group')
    return
  }
  if (typeof value !== 'string' || !GROUP_RE.test(value)) {
    throw new FaceProtocolError('bad_claims', 'group 含有非法字符或过长')
  }
}

function assertFaceSecurityClaims(claims: { level?: unknown }) {
  // 只校验“出现即合法”：旧票据/回执可以不带 level（按 L1 解释）。
  if (claims.level !== undefined && !isFaceSecurityLevel(claims.level)) {
    throw new FaceProtocolError('bad_claims', 'level 必须是 L1 或 L2')
  }
}

function assertOptionalBoolean(value: unknown, field: string) {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new FaceProtocolError('bad_claims', `${field} 必须是布尔值`)
  }
}

function assertOptionalFrameInt(value: unknown, field: string, min: number, max: number) {
  if (value === undefined) return
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new FaceProtocolError('bad_claims', `${field} 必须是 ${min}-${max} 的整数`)
  }
}

/** 票据帧策略：只校验“出现即合法”，旧票据允许完全不带 frameMode/minFrames/minConsistent */
function assertTicketFrameClaims(claims: {
  frameMode?: unknown
  minFrames?: unknown
  minConsistent?: unknown
}) {
  if (claims.frameMode !== undefined && !isFaceFrameMode(claims.frameMode)) {
    throw new FaceProtocolError('bad_claims', 'frameMode 必须是 off/optional/required')
  }
  assertOptionalFrameInt(claims.minFrames, 'minFrames', FACE_MIN_FRAMES_FLOOR, FACE_MIN_FRAMES_CEIL)
  assertOptionalFrameInt(claims.minConsistent, 'minConsistent', 1, FACE_MIN_FRAMES_CEIL)
  if (typeof claims.minFrames === 'number'
    && typeof claims.minConsistent === 'number'
    && claims.minConsistent > claims.minFrames) {
    throw new FaceProtocolError('bad_claims', 'minConsistent 不能大于 minFrames')
  }
}

/** 回执帧统计：出现即必须是合法整数/布尔；旧回执允许完全不带 */
function assertResultFrameClaims(claims: {
  frameCount?: unknown
  consistentFrames?: unknown
  consensus?: unknown
}) {
  assertOptionalFrameInt(claims.frameCount, 'frameCount', 0, FACE_FRAME_COUNT_CEIL)
  assertOptionalFrameInt(claims.consistentFrames, 'consistentFrames', 0, FACE_FRAME_COUNT_CEIL)
  if (typeof claims.frameCount === 'number'
    && typeof claims.consistentFrames === 'number'
    && claims.consistentFrames > claims.frameCount) {
    throw new FaceProtocolError('bad_claims', 'consistentFrames 不能大于 frameCount')
  }
  assertOptionalBoolean(claims.consensus, 'consensus')
}

function assertCommonSubjectClaims(claims: FaceTicketClaims | FaceResultClaims) {
  const purposes: FacePurpose[] = ['enroll', 'verify', 'identify']
  if (!purposes.includes(claims.purpose)) {
    throw new FaceProtocolError('bad_claims', 'purpose 无效')
  }

  const identify = claims.purpose === 'identify'
  if (identify) {
    if (claims.sub !== FACE_NIL_SUBJECT) {
      throw new FaceProtocolError('bad_claims', 'identify 的 sub 必须是全零 UUID')
    }
    assertGroup(claims.group, true)
  } else {
    if (!UUID_RE.test(claims.sub) || claims.sub === FACE_NIL_SUBJECT) {
      throw new FaceProtocolError('bad_claims', 'sub 必须是真实 UUID')
    }
    assertGroup(claims.group, false)
  }

  requireTokenString(claims.jti, 'jti', 16, 128)
  requireTokenString(claims.challenge, 'challenge', 8, 128)
  requireTokenString(claims.nonce, 'nonce', 16, 128)
  requireString(claims.dev, 'dev', 1, 64)
}

export function assertFaceTicketClaims(claims: FaceTicketClaims, expected: {
  purpose?: FacePurpose
  subjectId?: string
  device?: string
} = {}): FaceTicketClaims {
  assertCommonSubjectClaims(claims)
  assertFaceSecurityClaims(claims)
  assertTicketFrameClaims(claims)
  if (expected.purpose && claims.purpose !== expected.purpose) {
    throw new FaceProtocolError('bad_purpose', '票据用途不匹配')
  }
  if (expected.subjectId && claims.sub !== expected.subjectId) {
    throw new FaceProtocolError('bad_subject', '票据 subject 不匹配')
  }
  if (expected.device && claims.dev !== expected.device) {
    throw new FaceProtocolError('bad_device', '票据设备不匹配')
  }
  return claims
}

export function assertFaceResultClaims(claims: FaceResultClaims, expected: {
  purpose?: FacePurpose
  subjectId?: string
  device?: string
  challenge?: string
  ticketJti?: string
} = {}): FaceResultClaims {
  assertCommonSubjectClaims(claims)

  const outcomes: FaceOutcome[] = ['enrolled', 'match', 'no_match', 'identified']
  if (!outcomes.includes(claims.outcome)) {
    throw new FaceProtocolError('bad_claims', '回执 outcome 无效')
  }
  if (typeof claims.liveness !== 'boolean') {
    throw new FaceProtocolError('bad_claims', 'liveness 必须是布尔值')
  }
  assertFaceSecurityClaims(claims)
  assertResultFrameClaims(claims)

  if (claims.purpose === 'identify') {
    if (claims.outcome !== 'identified' && claims.outcome !== 'no_match') {
      throw new FaceProtocolError('bad_claims', 'identify 回执 outcome 无效')
    }
    if (!Array.isArray(claims.matches) || claims.matches.length > 5) {
      throw new FaceProtocolError('bad_claims', 'identify 回执 matches 无效')
    }
    for (const match of claims.matches) {
      if (!match || typeof match !== 'object' || !UUID_RE.test(match.sub) || match.sub === FACE_NIL_SUBJECT) {
        throw new FaceProtocolError('bad_claims', 'identify 命中 subject 无效')
      }
    }
    if (claims.outcome === 'identified' && claims.matches.length === 0) {
      throw new FaceProtocolError('bad_claims', 'identify 命中但没有候选')
    }
    if (claims.outcome === 'no_match' && claims.matches.length !== 0) {
      throw new FaceProtocolError('bad_claims', 'identify 未命中却带候选')
    }
  } else if (claims.matches !== undefined && claims.matches.length > 0) {
    throw new FaceProtocolError('bad_claims', '非 identify 回执不能带 matches')
  }

  if (claims.templateVersion !== undefined) {
    if (!Number.isSafeInteger(claims.templateVersion) || claims.templateVersion <= 0) {
      throw new FaceProtocolError('bad_claims', 'templateVersion 无效')
    }
  }
  if (claims.model !== undefined) {
    requireString(claims.model, 'model', 1, 64)
  }

  if (expected.purpose && claims.purpose !== expected.purpose) {
    throw new FaceProtocolError('bad_purpose', '回执用途不匹配')
  }
  if (expected.subjectId && claims.sub !== expected.subjectId) {
    throw new FaceProtocolError('bad_subject', '回执 subject 不匹配')
  }
  if (expected.device && claims.dev !== expected.device) {
    throw new FaceProtocolError('bad_device', '回执设备不匹配')
  }
  if (expected.challenge && claims.challenge !== expected.challenge) {
    throw new FaceProtocolError('bad_challenge', '回执 challenge 不匹配')
  }
  if (expected.ticketJti && claims.jti !== expected.ticketJti) {
    throw new FaceProtocolError('bad_ticket', '回执 jti 不匹配')
  }
  return claims
}

export function assertFaceDeletionReceiptClaims(claims: FaceDeletionReceiptClaims, expected: {
  subjectId?: string
  requestJti?: string
} = {}): FaceDeletionReceiptClaims {
  if (!UUID_RE.test(claims.sub)) {
    throw new FaceProtocolError('bad_claims', '删除回执 sub 必须是 UUID')
  }
  requireTokenString(claims.jti, 'jti', 16, 128)
  if (claims.outcome !== 'deleted') {
    throw new FaceProtocolError('bad_claims', '删除回执 outcome 无效')
  }
  if (expected.subjectId && claims.sub !== expected.subjectId) {
    throw new FaceProtocolError('bad_subject', '删除回执 subject 不匹配')
  }
  if (expected.requestJti && claims.jti !== expected.requestJti) {
    throw new FaceProtocolError('bad_ticket', '删除回执 jti 不匹配')
  }
  return claims
}

export function assertFaceAdminClaims(claims: FaceAdminClaims, expected: {
  purpose?: FaceAdminPurpose
  subjectId?: string
} = {}): FaceAdminClaims {
  requireTokenString(claims.jti, 'jti', 16, 128)
  if (!['admin_delete', 'admin_stats', 'admin_config'].includes(claims.purpose)) {
    throw new FaceProtocolError('bad_claims', '管理请求 purpose 无效')
  }

  if (claims.purpose === 'admin_config') {
    if (claims.sub !== 'config') {
      throw new FaceProtocolError('bad_claims', 'admin_config 的 sub 必须是 config')
    }
    const identify = claims.identify
    if (!isRecord(identify) || typeof identify.enabled !== 'boolean') {
      throw new FaceProtocolError('bad_claims', 'admin_config 必须携带 identify.enabled')
    }
    if (!Array.isArray(identify.groups) || identify.groups.length > FACE_IDENTIFY_GROUPS_MAX) {
      throw new FaceProtocolError('bad_claims', `identify.groups 必须是数组且不超过 ${FACE_IDENTIFY_GROUPS_MAX} 个`)
    }
    const seen = new Set<string>()
    for (const group of identify.groups) {
      if (typeof group !== 'string' || !GROUP_RE.test(group)) {
        throw new FaceProtocolError('bad_claims', 'identify.groups 含有非法分组名')
      }
      if (seen.has(group)) {
        throw new FaceProtocolError('bad_claims', 'identify.groups 不能重复')
      }
      seen.add(group)
    }
  } else {
    if (claims.identify !== undefined) {
      throw new FaceProtocolError('bad_claims', '非 admin_config 不能携带 identify 配置')
    }
    if (claims.purpose === 'admin_delete' ? !UUID_RE.test(claims.sub) : claims.sub !== 'stats') {
      throw new FaceProtocolError('bad_claims', '管理请求 sub 无效')
    }
  }

  if (expected.purpose && claims.purpose !== expected.purpose) {
    throw new FaceProtocolError('bad_purpose', '管理请求用途不匹配')
  }
  if (expected.subjectId && claims.sub !== expected.subjectId) {
    throw new FaceProtocolError('bad_subject', '管理请求 subject 不匹配')
  }
  return claims
}

/** 登记码去分隔符并转大写；用户输入时容忍空格、短横线 */
export function normalizeEnrollCode(code: string) {
  return code.toUpperCase().replace(/[^0-9A-Z]/g, '')
}

/**
 * 一次性登记码用 HMAC 存储，避免拖库后直接拿来登记。
 * 用控制面的 NUXT_APP_SECRET 作为 key，人脸服务不参与。
 */
export function hashEnrollCode(secret: string, code: string) {
  if (!secret) throw new FaceProtocolError('bad_key', '缺少登记码哈希密钥')
  const normalized = normalizeEnrollCode(code)
  if (normalized.length < 6 || normalized.length > 24) {
    throw new FaceProtocolError('bad_code', '登记码格式无效')
  }
  return createHmac('sha256', secret)
    .update(`enevts/face/enroll-code/v1:${normalized}`, 'utf8')
    .digest('hex')
}

/** 32 字符表，去掉 0/O/1/I，避免人工抄写出错 */
const ENROLL_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'

export function generateEnrollCode(groups = 2, groupSize = 4) {
  const bytes = randomBytes(groups * groupSize)
  const chars: string[] = []
  for (let i = 0; i < bytes.length; i++) {
    chars.push(ENROLL_ALPHABET[bytes[i]! % ENROLL_ALPHABET.length]!)
  }
  const out: string[] = []
  for (let g = 0; g < groups; g++) {
    out.push(chars.slice(g * groupSize, (g + 1) * groupSize).join(''))
  }
  return out.join('-')
}

/** 常量时间比较两个等长十六进制/字符串；长度不同直接 false */
export function safeEqualText(a: string, b: string) {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

// ---- 便捷封装：控制面签发 / 人脸服务验票 ----

export function issueFaceTicket(
  claims: Omit<FaceTicketClaims, 'iss' | 'aud' | 'v'>,
  privateKey: KeyObject,
  kid?: string,
) {
  return signJws({
    ...claims,
    iss: FACE_TICKET_ISSUER,
    aud: FACE_TICKET_AUDIENCE,
    v: FACE_PROTOCOL_VERSION,
  }, privateKey, kid)
}

export function verifyFaceTicket(
  token: string,
  publicKey: KeyObject,
  options: { kid?: string, toleranceSec?: number } = {},
) {
  const claims = verifyJws<FaceTicketClaims>(token, publicKey, {
    issuer: FACE_TICKET_ISSUER,
    audience: FACE_TICKET_AUDIENCE,
    maxTtlSec: 300,
    clockToleranceSec: options.toleranceSec ?? 30,
    kid: options.kid,
  })
  return assertFaceTicketClaims(claims)
}

export function issueFaceResult(
  claims: Omit<FaceResultClaims, 'iss' | 'aud' | 'v'>,
  privateKey: KeyObject,
  kid?: string,
) {
  return signJws({
    ...claims,
    iss: FACE_RESULT_ISSUER,
    aud: FACE_RESULT_AUDIENCE,
    v: FACE_PROTOCOL_VERSION,
  }, privateKey, kid)
}

export function verifyFaceResult(
  token: string,
  publicKey: KeyObject,
  options: { kid?: string, toleranceSec?: number } = {},
) {
  const claims = verifyJws<FaceResultClaims>(token, publicKey, {
    issuer: FACE_RESULT_ISSUER,
    audience: FACE_RESULT_AUDIENCE,
    maxTtlSec: 120,
    clockToleranceSec: options.toleranceSec ?? 30,
    kid: options.kid,
  })
  return assertFaceResultClaims(claims)
}

export function issueFaceAdminRequest(
  claims: Omit<FaceAdminClaims, 'iss' | 'aud' | 'v'>,
  privateKey: KeyObject,
  kid?: string,
) {
  return signJws({
    ...claims,
    iss: FACE_TICKET_ISSUER,
    aud: FACE_ADMIN_AUDIENCE,
    v: FACE_PROTOCOL_VERSION,
  }, privateKey, kid)
}

export function verifyFaceDeletionReceipt(
  token: string,
  publicKey: KeyObject,
  options: { kid?: string, toleranceSec?: number } = {},
) {
  const claims = verifyJws<FaceDeletionReceiptClaims>(token, publicKey, {
    issuer: FACE_RESULT_ISSUER,
    audience: FACE_RESULT_AUDIENCE,
    maxTtlSec: 120,
    clockToleranceSec: options.toleranceSec ?? 30,
    kid: options.kid,
  })
  return assertFaceDeletionReceiptClaims(claims)
}

export function issueFaceDeletionReceipt(
  claims: Omit<FaceDeletionReceiptClaims, 'iss' | 'aud' | 'v'>,
  privateKey: KeyObject,
  kid?: string,
) {
  return signJws({
    ...claims,
    iss: FACE_RESULT_ISSUER,
    aud: FACE_RESULT_AUDIENCE,
    v: FACE_PROTOCOL_VERSION,
  }, privateKey, kid)
}

export function verifyFaceAdminRequest(
  token: string,
  publicKey: KeyObject,
  options: { kid?: string, toleranceSec?: number } = {},
) {
  const claims = verifyJws<FaceAdminClaims>(token, publicKey, {
    issuer: FACE_TICKET_ISSUER,
    audience: FACE_ADMIN_AUDIENCE,
    maxTtlSec: 120,
    clockToleranceSec: options.toleranceSec ?? 30,
    kid: options.kid,
  })
  return assertFaceAdminClaims(claims)
}
