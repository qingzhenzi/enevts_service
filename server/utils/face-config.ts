import type { KeyObject } from 'node:crypto'
import { loadFacePrivateKey, loadFacePublicKey, FaceProtocolError } from '~~/shared/face-protocol'

export interface FaceControlConfig {
  /** 控制面访问人脸服务的内网地址（删除、健康检查） */
  serviceUrl: string
  /** 终端访问人脸服务的地址；与内网地址不同时单独配置 */
  deviceUrl: string
  ticketPrivateKey: KeyObject
  ticketKid: string | null
  resultPublicKey: KeyObject
  resultKid: string | null
  ticketTtlSec: number
  enrollCodeTtlSec: number
  requestTimeoutMs: number
  identifyEnabled: boolean
  defaultGroup: string
  /** 多帧 burst：required 时回执至少需要这么多帧 */
  burstMinFrames: number
  /** 多帧 burst：required 时回执至少需要这么多一致帧（<= burstMinFrames） */
  burstMinConsistent: number
}

let cached: FaceControlConfig | null = null
let cachedError: Error | null = null

export function isFaceEnabled() {
  return String(process.env.FACE_ENABLED ?? '').toLowerCase() === 'true'
}

export type FaceRatePurpose = 'verify' | 'identify' | 'enroll'

const FACE_RATE_DEFAULTS: Record<FaceRatePurpose, { key: string, fallback: number }> = {
  verify: { key: 'DEVICE_FACE_VERIFY_PER_MIN', fallback: 60 },
  identify: { key: 'DEVICE_FACE_IDENTIFY_PER_MIN', fallback: 30 },
  enroll: { key: 'DEVICE_FACE_ENROLL_PER_MIN', fallback: 10 },
}

/** 单设备人脸端点限流；门禁大厅比 1:1 更需要额度，默认 identify 30/min。 */
export function getFaceRateLimitPerMin(purpose: FaceRatePurpose) {
  const { key, fallback } = FACE_RATE_DEFAULTS[purpose]
  return intEnv(process.env[key], fallback, 1, 100_000)
}

function intEnv(value: string | undefined, fallback: number, min: number, max: number) {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return fallback
  return parsed
}

/**
 * 多帧 burst 阈值。
 * FACE_BURST_MIN_FRAMES 默认 6，范围 2..12；
 * FACE_BURST_MIN_CONSISTENT 默认 4，必须 <= minFrames（非法或越界时回退/收敛到 minFrames）。
 */
export function getFaceBurstConfig() {
  const minFrames = intEnv(process.env.FACE_BURST_MIN_FRAMES, 6, 2, 12)
  const fallbackConsistent = Math.min(4, minFrames)
  const minConsistent = Math.min(
    intEnv(process.env.FACE_BURST_MIN_CONSISTENT, fallbackConsistent, 1, 12),
    minFrames,
  )
  return { minFrames, minConsistent }
}

/**
 * 控制面侧的人脸配置。
 *
 * 只有控制面持有 FACE_TICKET_PRIVATE_KEY；它签出的票据只含 subject_id，
 * 不含姓名/手机号/工号。人脸服务返回值用 FACE_RESULT_PUBLIC_KEY 验签。
 */
export function getFaceControlConfig(): FaceControlConfig {
  if (!isFaceEnabled()) {
    throw createError({
      statusCode: 503,
      message: '人脸服务未启用（FACE_ENABLED=false）',
      data: { code: 'face_disabled' },
    })
  }
  if (cached) return cached
  if (cachedError) {
    throw createError({
      statusCode: 503,
      message: '人脸服务配置无效，请检查环境变量',
      data: { code: 'face_misconfigured' },
    })
  }

  try {
    const serviceUrl = (process.env.FACE_SERVICE_URL ?? '').trim().replace(/\/+$/, '')
    if (!/^https?:\/\/[^\s]+$/i.test(serviceUrl)) {
      throw new Error('FACE_SERVICE_URL 必须是 http(s) 地址')
    }

    // 默认同源相对路径 /face：浏览器按当前页面域名直连（Caddy 剥前缀反代到人脸服务），
    // 网关域名、回环、局域网 IP 任意接入方式都不会不同源；写死绝对地址时换访问域名必触发跨源错误。
    const deviceUrl = (process.env.FACE_DEVICE_URL ?? '').trim().replace(/\/+$/, '') || '/face'
    if (!/^(https?:\/\/[^\s]+|\/(?!\/)[^\s]*)$/i.test(deviceUrl)) {
      throw new Error('FACE_DEVICE_URL 必须是 http(s) 地址或以 / 开头的同源路径')
    }

    const burst = getFaceBurstConfig()

    cached = {
      serviceUrl,
      deviceUrl,
      ticketPrivateKey: loadFacePrivateKey(process.env.FACE_TICKET_PRIVATE_KEY ?? '', 'FACE_TICKET_PRIVATE_KEY'),
      ticketKid: (process.env.FACE_TICKET_KID ?? '').trim() || null,
      resultPublicKey: loadFacePublicKey(process.env.FACE_RESULT_PUBLIC_KEY ?? '', 'FACE_RESULT_PUBLIC_KEY'),
      resultKid: (process.env.FACE_RESULT_KID ?? '').trim() || null,
      ticketTtlSec: intEnv(process.env.FACE_TICKET_TTL_SEC, 60, 15, 120),
      enrollCodeTtlSec: intEnv(process.env.FACE_ENROLL_CODE_TTL_SEC, 600, 120, 3600),
      requestTimeoutMs: intEnv(process.env.FACE_REQUEST_TIMEOUT_MS, 5_000, 500, 30_000),
      // 设计默认启用 1:N（纯刷脸）；仅当显式设为 false/0/no/off 才关闭。网页保存过 1:N 设置后以 app_settings 为准。
      identifyEnabled: !['false', '0', 'no', 'off'].includes(String(process.env.FACE_IDENTIFY_ENABLED ?? 'true').trim().toLowerCase()),
      defaultGroup: (process.env.FACE_DEFAULT_GROUP ?? 'default').trim() || 'default',
      burstMinFrames: burst.minFrames,
      burstMinConsistent: burst.minConsistent,
    }
    return cached
  } catch (err) {
    cachedError = err as Error
    log.error('face.config.invalid', { message: (err as Error).message })
    if (err instanceof FaceProtocolError) {
      throw createError({
        statusCode: 503,
        message: '人脸服务密钥配置无效，请检查环境变量',
        data: { code: 'face_misconfigured' },
      })
    }
    throw createError({
      statusCode: 503,
      message: '人脸服务配置无效，请检查环境变量',
      data: { code: 'face_misconfigured' },
    })
  }
}
