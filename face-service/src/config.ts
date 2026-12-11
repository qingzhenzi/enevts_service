import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { KeyObject } from 'node:crypto'
import { loadFacePrivateKey, loadFacePublicKey } from '../../shared/face-protocol.ts'

export type FaceProviderKind = 'mock' | 'http'

export interface FaceServiceConfig {
  host: string
  port: number
  dbPath: string
  provider: FaceProviderKind
  engineUrl: string | null
  engineToken: string | null
  engineTimeoutMs: number

  /**
   * IR 活体 provider。null 表示未配置：L2 + irMode=required 会 fail-closed（503），
   * irMode=optional 会标记 irSkipped，绝不 mock 成“通过”。
   */
  irLivenessUrl: string | null
  irLivenessToken: string | null
  irLivenessTimeoutMs: number

  ticketPublicKey: KeyObject
  ticketKid: string | null
  resultPrivateKey: KeyObject
  resultKid: string | null
  masterKey: Buffer
  previousMasterKeys: Buffer[]

  matchThreshold: number
  identifyEnabled: boolean
  identifyThreshold: number
  identifyMinMargin: number
  identifyTopK: number
  identifyMaxTemplates: number
  identifyGroups: string[]
  defaultGroup: string
  livenessRequired: boolean
  livenessThreshold: number

  /** 单次请求最多接受多少帧（1..16，默认 12）；超过直接 400 too_many_frames */
  burstMaxFrames: number
  /** 票据未带 minFrames 时的本地缺省值；已按 burstMaxFrames 收敛 */
  burstMinFrames: number
  /** 票据未带 minConsistent 时的本地缺省值；不大于 burstMinFrames */
  burstMinConsistent: number
  /** 多帧分数标准差上限；超过视为帧间不稳定，consensus=false */
  burstMaxScoreStd: number
  /** 登记多帧两两余弦均值下限；低于它的帧视为离群，不参与模板 */
  burstMinPairwise: number

  maxImageBytes: number
  maxBodyBytes: number
  rateLimitPerMinute: number
  rateLimitPerIpPerMinute: number
  trustProxy: boolean
  vacuumOnDelete: boolean

  tls: { cert: Buffer, key: Buffer } | null
  warnings: string[]
}

function boolEnv(value: string | undefined, fallback: boolean) {
  if (value === undefined || value === '') return fallback
  return !['0', 'false', 'no', 'off'].includes(value.trim().toLowerCase())
}

function intEnv(value: string | undefined, fallback: number, min: number, max: number) {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return fallback
  return parsed
}

function numberEnv(value: string | undefined, fallback: number, min: number, max: number) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback
  return parsed
}

function masterKey(value: string | undefined, field: string): Buffer {
  if (!value) throw new Error(`${field} 未设置`)
  const normalized = value.trim().replace(/\s+/g, '').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const raw = Buffer.from(normalized, 'base64url')
  if (raw.length !== 32) {
    throw new Error(`${field} 必须是 32 字节的 base64url（openssl rand -base64 32 后转 base64url）`)
  }
  return raw
}

/**
 * 人脸服务配置：所有安全相关项启动即校验，配置错了宁可不启动，
 * 也不要带着「看起来能用」的弱配置上线。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): FaceServiceConfig {
  const warnings: string[] = []

  // 生产默认接真实引擎；mock 只允许显式设置，避免漏配时静默跑假数据。
  const provider = (env.FACE_PROVIDER ?? 'http').trim().toLowerCase()
  if (provider !== 'mock' && provider !== 'http') {
    throw new Error('FACE_PROVIDER 只能是 mock 或 http')
  }
  if (provider === 'mock') {
    warnings.push('FACE_PROVIDER=mock 只用于开发/测试，不会做真实人脸识别；生产必须接真实引擎')
  }

  const engineUrl = (env.FACE_ENGINE_URL ?? '').trim().replace(/\/+$/, '') || null
  if (provider === 'http' && !engineUrl) {
    throw new Error('FACE_PROVIDER=http 时必须设置 FACE_ENGINE_URL')
  }

  const maxImageBytes = intEnv(env.FACE_MAX_IMAGE_BYTES, 2 * 1024 * 1024, 16 * 1024, 8 * 1024 * 1024)

  // 多帧 burst：maxFrames 是单请求硬上限；minFrames/minConsistent 用于 required 策略。
  // 三个阈值都要能容忍控制面下发的旧票据（旧票据不带 frameMode，按 off 单帧放行）。
  const burstMaxFrames = intEnv(env.FACE_BURST_MAX_FRAMES, 12, 1, 16)
  const configuredMinFrames = intEnv(env.FACE_BURST_MIN_FRAMES, 6, 1, 16)
  const configuredMinConsistent = intEnv(env.FACE_BURST_MIN_CONSISTENT, 4, 1, 16)
  const burstMinFrames = Math.min(configuredMinFrames, burstMaxFrames)
  const burstMinConsistent = Math.min(configuredMinConsistent, burstMinFrames)
  if (burstMinFrames !== configuredMinFrames || burstMinConsistent !== configuredMinConsistent) {
    warnings.push('FACE_BURST_MIN_FRAMES/FACE_BURST_MIN_CONSISTENT 已按 FACE_BURST_MAX_FRAMES 收敛')
  }

  // IR 是可选第二张图：body 要能同时装下 RGB + IR 两份 base64，否则 L2 请求会在
  // 进入业务逻辑之前就被 413 拦掉。
  const irLivenessUrl = (env.FACE_IR_LIVENESS_URL ?? '').trim().replace(/\/+$/, '') || null
  if (irLivenessUrl && !/^https?:\/\//i.test(irLivenessUrl)) {
    throw new Error('FACE_IR_LIVENESS_URL 必须是 http(s) URL')
  }
  const irLivenessToken = (env.FACE_IR_LIVENESS_TOKEN ?? '').trim() || null
  if (irLivenessToken && !irLivenessUrl) {
    warnings.push('FACE_IR_LIVENESS_TOKEN 已设置但 FACE_IR_LIVENESS_URL 为空：IR 活体不会启用')
  }

  const tlsCert = (env.FACE_TLS_CERT ?? '').trim()
  const tlsKey = (env.FACE_TLS_KEY ?? '').trim()
  if (Boolean(tlsCert) !== Boolean(tlsKey)) {
    throw new Error('FACE_TLS_CERT 与 FACE_TLS_KEY 必须同时设置')
  }

  const host = (env.FACE_HOST ?? '127.0.0.1').trim() || '127.0.0.1'
  if (host === '0.0.0.0') {
    warnings.push('FACE_HOST=0.0.0.0：人脸服务会监听所有网卡，请确认前面有防火墙/网关，不要直接暴露公网')
  }

  const previous = (env.FACE_MASTER_KEY_PREVIOUS ?? '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
    .map((item, index) => masterKey(item, `FACE_MASTER_KEY_PREVIOUS[${index}]`))

  const livenessRequired = boolEnv(env.FACE_LIVENESS_REQUIRED, true)
  if (!livenessRequired) {
    warnings.push('FACE_LIVENESS_REQUIRED=false：照片/视频攻击风险显著上升，只应在受控内网或调试时使用')
  }

  const trustProxy = boolEnv(env.FACE_TRUST_PROXY, false)
  if (trustProxy) {
    warnings.push('FACE_TRUST_PROXY=true：X-Forwarded-For 会被采信，必须确保只有可信反代能访问本服务')
  }

  return {
    host,
    port: intEnv(env.FACE_PORT, 3100, 1, 65535),
    dbPath: resolve(env.FACE_DB_PATH?.trim() || './data/face.db'),
    provider,
    engineUrl,
    engineToken: (env.FACE_ENGINE_TOKEN ?? '').trim() || null,
    engineTimeoutMs: intEnv(env.FACE_ENGINE_TIMEOUT_MS, 8_000, 500, 60_000),

    irLivenessUrl,
    irLivenessToken,
    irLivenessTimeoutMs: intEnv(env.FACE_IR_LIVENESS_TIMEOUT_MS, 3_000, 200, 30_000),

    ticketPublicKey: loadFacePublicKey(env.FACE_TICKET_PUBLIC_KEY ?? '', 'FACE_TICKET_PUBLIC_KEY'),
    ticketKid: (env.FACE_TICKET_KID ?? '').trim() || null,
    resultPrivateKey: loadFacePrivateKey(env.FACE_RESULT_PRIVATE_KEY ?? '', 'FACE_RESULT_PRIVATE_KEY'),
    resultKid: (env.FACE_RESULT_KID ?? '').trim() || null,
    masterKey: masterKey(env.FACE_MASTER_KEY, 'FACE_MASTER_KEY'),
    previousMasterKeys: previous,

    matchThreshold: numberEnv(env.FACE_MATCH_THRESHOLD, 0.58, 0.05, 0.99),
    identifyEnabled: boolEnv(env.FACE_IDENTIFY_ENABLED, false),
    identifyThreshold: numberEnv(env.FACE_IDENTIFY_THRESHOLD, 0.70, 0.05, 0.99),
    identifyMinMargin: numberEnv(env.FACE_IDENTIFY_MIN_MARGIN, 0.12, 0, 0.5),
    identifyTopK: intEnv(env.FACE_IDENTIFY_TOP_K, 1, 1, 5),
    identifyMaxTemplates: intEnv(env.FACE_IDENTIFY_MAX_TEMPLATES, 2_000, 1, 100_000),
    identifyGroups: (env.FACE_IDENTIFY_GROUPS ?? '')
      .split(',')
      .map(item => item.trim())
      .filter(Boolean),
    defaultGroup: (env.FACE_DEFAULT_GROUP ?? 'default').trim() || 'default',
    livenessRequired,
    livenessThreshold: numberEnv(env.FACE_LIVENESS_THRESHOLD, 0.5, 0, 1),

    burstMaxFrames,
    burstMinFrames,
    burstMinConsistent,
    burstMaxScoreStd: numberEnv(env.FACE_BURST_MAX_SCORE_STD, 0.08, 0, 1),
    burstMinPairwise: numberEnv(env.FACE_BURST_MIN_PAIRWISE, 0.45, 0.05, 0.99),

    maxImageBytes,
    // 最多 burstMaxFrames 张 RGB + 1 张 IR，各自 maxImageBytes，base64 膨胀 4/3，再留 JSON 余量。
    // 无论是否配置 IR provider 都按满帧放宽：optional 模式在 provider 临时不可用时
    // 仍会收到 IR 图，不能因为配置缺失就把请求 413 掉。
    maxBodyBytes: Math.ceil(maxImageBytes * (burstMaxFrames + 1) * 4 / 3) + 64 * 1024,
    rateLimitPerMinute: intEnv(env.FACE_RATE_LIMIT_PER_MIN, 120, 1, 100_000),
    rateLimitPerIpPerMinute: intEnv(env.FACE_RATE_LIMIT_PER_IP_PER_MIN, 300, 1, 100_000),
    trustProxy,
    vacuumOnDelete: boolEnv(env.FACE_VACUUM_ON_DELETE, false),

    tls: tlsCert && tlsKey
      ? { cert: readFileSync(resolve(tlsCert)), key: readFileSync(resolve(tlsKey)) }
      : null,
    warnings,
  }
}
