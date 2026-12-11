/**
 * IR 活体 provider（L2）。
 *
 * IR 活体不是 SeetaFace6 的 RGB 静默活体，必须由能消费 IR 图的独立服务/SDK 判定。
 * 这里的 provider 只做一个很窄的适配：
 *
 *   POST {FACE_IR_LIVENESS_URL}/v1/ir-liveness
 *   { "rgb": "<base64>", "ir": "<base64>", "mime": "image/jpeg" }
 *   → { "passed": true, "score": 0.93, "reason": "real_face", "provider": "vendor-ir-v1" }
 *
 * 约定：
 * - 不落盘、不打印图像/base64；只把分数/原因带回调用方。
 * - 未配置 URL 时显式报 `ir_not_configured`，**绝不 mock**：IR 是安全能力，
 *   静默返回“通过”会把 L2 降级成 L1 却对外仍宣称 L2。
 * - 超时/5xx/不可达抛稳定错误码，由 app 层按 irMode 决定 503 还是 irSkipped。
 */

export interface IrLivenessInput {
  /** RGB 图；与终端上传的 RGB 是同一帧 */
  rgb: Buffer
  /** IR 图；只在内存中转发，不落盘 */
  ir: Buffer
  /** RGB/IR 的 MIME，当前终端统一上传 JPEG */
  mime: string
}

export interface IrLivenessResult {
  passed: boolean
  /** 0-1 的活体分数；只用于审计/排障，不回给终端 */
  score: number
  /** provider 给出的稳定原因，如 real_face / spoof / print_attack */
  reason: string
  /** 可选的 provider 标识，仅用于审计 */
  provider?: string
}

export type IrLivenessErrorCode =
  | 'ir_not_configured'
  | 'ir_unreachable'
  | 'ir_timeout'
  | 'ir_unavailable'
  | 'ir_auth_failed'
  | 'ir_bad_response'
  | 'ir_error'

export class IrLivenessError extends Error {
  readonly code: IrLivenessErrorCode

  constructor(code: IrLivenessErrorCode, message: string) {
    super(message)
    this.name = 'IrLivenessError'
    this.code = code
  }
}

export interface IrLivenessProvider {
  /** 稳定名字，只用于日志/审计 */
  readonly name: string
  /** 是否配置了 provider；false 时 check() 必抛 ir_not_configured */
  readonly configured: boolean
  check(input: IrLivenessInput): Promise<IrLivenessResult>
}

export interface IrLivenessOptions {
  /** provider 根地址；空值表示未配置（不是 mock） */
  irLivenessUrl: string | null
  /** 可选 Bearer token，不给终端看 */
  irLivenessToken?: string | null
  /** 调用超时；默认 3000ms，和发动机超时分开 */
  irLivenessTimeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 3_000
const MAX_REASON_LENGTH = 128
const MAX_PROVIDER_LENGTH = 64

function normalizeUrl(value: string | null | undefined): string | null {
  return (value ?? '').trim().replace(/\/+$/, '') || null
}

function optionalText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text ? text.slice(0, maxLength) : undefined
}

function badResponse(message: string): never {
  throw new IrLivenessError('ir_bad_response', message)
}

/**
 * 严格校验 provider 返回，避免“字符串 true”“NaN 分数”被当成通过。
 * 分数必须是 0-1 的有限数值；reason 必须是非空短字符串。
 */
export function parseIrLivenessResult(body: unknown): IrLivenessResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    badResponse('IR 活体服务返回的不是 JSON 对象')
  }
  const record = body as Record<string, unknown>

  if (typeof record.passed !== 'boolean') {
    badResponse('IR 活体服务的 passed 必须是布尔值')
  }
  if (typeof record.score !== 'number' || !Number.isFinite(record.score)) {
    badResponse('IR 活体服务的 score 必须是有限数值')
  }
  if (record.score < 0 || record.score > 1) {
    badResponse('IR 活体服务的 score 必须在 0-1 之间')
  }
  if (typeof record.reason !== 'string') {
    badResponse('IR 活体服务的 reason 必须是字符串')
  }

  const reason = record.reason.trim()
  if (!reason || reason.length > MAX_REASON_LENGTH) {
    badResponse('IR 活体服务的 reason 不能为空且不能超过 128 字符')
  }

  const provider = optionalText(record.provider, MAX_PROVIDER_LENGTH)
  return {
    passed: record.passed,
    score: record.score,
    reason,
    ...(provider ? { provider } : {}),
  }
}

function isTimeoutError(err: unknown) {
  const name = (err as Error)?.name
  return name === 'TimeoutError' || name === 'AbortError'
}

class HttpIrLivenessProvider implements IrLivenessProvider {
  readonly name = 'http-ir'
  readonly configured: boolean
  private readonly url: string | null
  private readonly token: string | null
  private readonly timeoutMs: number

  constructor(options: IrLivenessOptions) {
    this.url = normalizeUrl(options.irLivenessUrl)
    this.configured = this.url !== null
    this.token = (options.irLivenessToken ?? '').trim() || null
    const timeout = Number(options.irLivenessTimeoutMs)
    this.timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS
  }

  async check(input: IrLivenessInput): Promise<IrLivenessResult> {
    if (!this.url) {
      throw new IrLivenessError('ir_not_configured', 'IR 活体 provider 未配置')
    }

    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (this.token) headers.authorization = `Bearer ${this.token}`

    let response: Response
    try {
      response = await fetch(`${this.url}/v1/ir-liveness`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          rgb: input.rgb.toString('base64'),
          ir: input.ir.toString('base64'),
          mime: input.mime,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (err) {
      // 错误信息只带分类，绝不带 URL query/请求体，避免 base64 进日志。
      if (isTimeoutError(err)) {
        throw new IrLivenessError('ir_timeout', 'IR 活体服务处理超时')
      }
      throw new IrLivenessError('ir_unreachable', 'IR 活体服务不可达')
    }

    if (!response.ok) {
      // 不读取、不透传 provider 的错误 body：调用方只需要稳定错误码。
      if (response.status === 401 || response.status === 403) {
        throw new IrLivenessError('ir_auth_failed', 'IR 活体服务鉴权失败')
      }
      if (response.status === 504) {
        throw new IrLivenessError('ir_timeout', 'IR 活体服务处理超时')
      }
      if (response.status === 429 || response.status >= 500) {
        throw new IrLivenessError('ir_unavailable', 'IR 活体服务暂时不可用')
      }
      throw new IrLivenessError('ir_error', `IR 活体服务返回 ${response.status}`)
    }

    let body: unknown
    try {
      body = await response.json()
    } catch {
      throw new IrLivenessError('ir_bad_response', 'IR 活体服务返回的不是 JSON')
    }
    return parseIrLivenessResult(body)
  }
}

/** 配置 → provider。没有 URL 时返回 configured=false 的实例，调用方明确走“未配置”分支 */
export function createIrLivenessProvider(options: IrLivenessOptions): IrLivenessProvider {
  return new HttpIrLivenessProvider(options)
}
