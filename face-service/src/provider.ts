import { createHash } from 'node:crypto'
import { normalizeEmbedding, VectorError } from './vector.ts'
import type { FaceServiceConfig } from './config.ts'
import type { FacePurpose } from '../../shared/face-protocol.ts'

export interface AnalyzeInput {
  image: Buffer
  mime: string
  purpose: FacePurpose
}

export interface AnalyzeQuality {
  passed: boolean
  score: number
}

export interface AnalyzeResult {
  embedding: number[]
  liveness: { passed: boolean, score: number }
  /** 引擎返回的模型标识；模板按它做兼容性判断 */
  model: string
  dim: number
  /**
   * 引擎的质量评估。旧引擎不返回或未请求 quality 时整个字段缺省，
   * 调用方必须跳过质量门，否则会把所有请求都拦掉。
   */
  quality?: AnalyzeQuality
  /** 引擎家族（如 seetaface6），只用于排障与审计 */
  modelFamily?: string
  /** 引擎版本，只用于排障与审计 */
  engineVersion?: string
}

export interface FaceProvider {
  readonly name: string
  analyze(input: AnalyzeInput): Promise<AnalyzeResult>
}

export class FaceProviderError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'FaceProviderError'
    this.code = code
  }
}

const MOCK_MODEL = 'mock-arcface-128'
const MOCK_DIM = 128

function mockSeed(image: Buffer) {
  const marker = Buffer.from('MOCKFACE:', 'utf8')
  const at = image.indexOf(marker)
  if (at >= 0) {
    const tail = image.subarray(at + marker.length)
    const end = tail.indexOf(0x0a)
    return tail.subarray(0, end === -1 ? Math.min(tail.length, 64) : end).toString('utf8').trim()
  }
  return createHash('sha256').update(image).digest('hex')
}

function mockEmbedding(seed: string): number[] {
  const out: number[] = new Array(MOCK_DIM)
  for (let i = 0; i < MOCK_DIM; i++) {
    const digest = createHash('sha256').update(`${seed}:${i}`).digest()
    const value = digest.readUInt32BE(0) / 0xffffffff
    out[i] = value * 2 - 1
  }
  return normalizeEmbedding(out)
}

/**
 * 开发/测试用：从图片字节里提取一个稳定 seed，同一个 seed 得到同一个向量。
 * 它不做任何真实人脸分析，生产环境必须用 FACE_PROVIDER=http 接真实引擎。
 */
class MockFaceProvider implements FaceProvider {
  readonly name = MOCK_MODEL

  async analyze(input: AnalyzeInput): Promise<AnalyzeResult> {
    if (input.image.length < 32) {
      throw new FaceProviderError('bad_image', '图片太小')
    }

    const seed = mockSeed(input.image)
    const livenessPassed = !input.image.includes(Buffer.from('NOLIVE')) && input.image.length >= 64

    return {
      embedding: mockEmbedding(seed),
      liveness: { passed: livenessPassed, score: livenessPassed ? 0.99 : 0.01 },
      model: MOCK_MODEL,
      dim: MOCK_DIM,
    }
  }
}

/**
 * 生产用：把图片转发给独立的人脸分析引擎（InsightFace/ArcFace 等），
 * 引擎返回归一化前的 embedding、活体分数和模型标识。
 *
 * 约定：
 *   POST {FACE_ENGINE_URL}/v1/analyze
 *   { image: base64, mime, purpose }
 *   → { embedding: number[], liveness: { passed?: boolean, score: number }, model?: string }
 *
 * 引擎本身应在内网、单独部署；本服务不把原图落盘或写日志。
 */
function assertImageMagic(image: Buffer) {
  const jpeg = image.length > 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff
  const png = image.length > 8 && image.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const webp = image.length > 12
    && image.subarray(0, 4).toString('ascii') === 'RIFF'
    && image.subarray(8, 12).toString('ascii') === 'WEBP'

  if (!jpeg && !png && !webp) {
    throw new FaceProviderError('bad_image', '只接受 JPEG/PNG/WebP 图片')
  }
}

function clamp01(value: number) {
  return Math.max(0, Math.min(1, value))
}

function optionalName(value: unknown, max = 64) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text ? text.slice(0, max) : undefined
}

/**
 * 引擎的 quality 是可选对象 `{ passed, score }`。
 * 只有明确给出布尔 passed 才参与质量门；只给分数或字段缺失时视为旧引擎，交由调用方跳过。
 */
function parseQuality(value: unknown, fallbackScore: number): AnalyzeQuality | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.passed !== 'boolean') return undefined

  const score = Number(record.score)
  return {
    passed: record.passed,
    score: Number.isFinite(score) ? clamp01(score) : fallbackScore,
  }
}

interface EngineErrorBody {
  code?: string
  message?: string
}

/** 把引擎的错误码映射成 face-service 的稳定错误码；未知错误不向外透传原文 */
function engineFailure(status: number, body: unknown): FaceProviderError {
  const payload = body && typeof body === 'object' ? body as Record<string, unknown> : {}
  const rawError = payload.error
  const detail: EngineErrorBody = rawError && typeof rawError === 'object'
    ? rawError as EngineErrorBody
    : {}

  if (status === 401 || status === 403) {
    return new FaceProviderError('engine_auth_failed', '人脸引擎鉴权失败')
  }
  if (detail.code === 'no_face') {
    return new FaceProviderError('engine_no_face', '未检测到人脸，请重新采集')
  }
  if (detail.code === 'bad_image' || status === 400) {
    return new FaceProviderError('bad_image', '人脸引擎无法解码这张图片')
  }
  if (detail.code === 'payload_too_large' || status === 413) {
    return new FaceProviderError('bad_image', '图片超出人脸引擎上限')
  }
  if (detail.code === 'analyze_timeout' || status === 504) {
    return new FaceProviderError('engine_timeout', '人脸引擎处理超时')
  }
  if (
    status === 429
    || status >= 500
    || detail.code === 'engine_unavailable'
    || detail.code === 'overloaded'
  ) {
    return new FaceProviderError('engine_unavailable', '人脸引擎暂时不可用')
  }
  return new FaceProviderError('engine_error', `人脸引擎返回 ${status}`)
}


class HttpFaceProvider implements FaceProvider {
  readonly name = 'http'
  private readonly config: FaceServiceConfig

  constructor(config: FaceServiceConfig) {
    this.config = config
  }

  async analyze(input: AnalyzeInput): Promise<AnalyzeResult> {
    assertImageMagic(input.image)

    if (!this.config.engineUrl) {
      throw new FaceProviderError('engine_not_configured', '人脸引擎未配置')
    }

    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (this.config.engineToken) {
      headers.authorization = `Bearer ${this.config.engineToken}`
    }

    let response: Response
    try {
      response = await fetch(`${this.config.engineUrl}/v1/analyze`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          image: input.image.toString('base64'),
          mime: input.mime,
          purpose: input.purpose,
        }),
        signal: AbortSignal.timeout(this.config.engineTimeoutMs),
      })
    } catch (err) {
      const name = (err as Error)?.name
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new FaceProviderError('engine_timeout', '人脸引擎处理超时')
      }
      throw new FaceProviderError('engine_unreachable', `人脸引擎不可达：${(err as Error).message}`)
    }

    if (!response.ok) {
      let errorBody: unknown = null
      try {
        errorBody = await response.json()
      } catch {
        // 引擎错误响应不是 JSON 时只按状态码归类
      }
      throw engineFailure(response.status, errorBody)
    }

    let body: any
    try {
      body = await response.json()
    } catch {
      throw new FaceProviderError('engine_bad_response', '人脸引擎返回的不是 JSON')
    }

    let embedding: number[]
    try {
      embedding = normalizeEmbedding(body?.embedding)
    } catch (err) {
      if (err instanceof VectorError) {
        throw new FaceProviderError('engine_bad_embedding', err.message)
      }
      throw err
    }

    const rawScore = Number(body?.liveness?.score)
    const score = Number.isFinite(rawScore) ? clamp01(rawScore) : 0
    const passed = typeof body?.liveness?.passed === 'boolean'
      ? body.liveness.passed
      : score >= this.config.livenessThreshold

    // 引擎声明的 dim 必须和实际向量长度一致，否则模板会以错误维度落库。
    if (body?.dim !== undefined) {
      const declaredDim = Number(body.dim)
      if (!Number.isInteger(declaredDim) || declaredDim <= 0) {
        throw new FaceProviderError('engine_bad_response', '人脸引擎返回的 dim 无效')
      }
      if (declaredDim !== embedding.length) {
        throw new FaceProviderError(
          'engine_bad_response',
          `人脸引擎 dim=${declaredDim} 与向量长度 ${embedding.length} 不一致`,
        )
      }
    }

    const model = optionalName(body?.model) ?? 'external-engine'
    const quality = parseQuality(body?.quality, score)
    const modelFamily = optionalName(body?.modelFamily) ?? optionalName(body?.model_family)
    const engineVersion = optionalName(body?.engineVersion) ?? optionalName(body?.engine_version)

    return {
      embedding,
      liveness: { passed, score },
      model,
      dim: embedding.length,
      ...(quality ? { quality } : {}),
      ...(modelFamily ? { modelFamily } : {}),
      ...(engineVersion ? { engineVersion } : {}),
    }
  }
}

export function createProvider(config: FaceServiceConfig): FaceProvider {
  return config.provider === 'http'
    ? new HttpFaceProvider(config)
    : new MockFaceProvider()
}
