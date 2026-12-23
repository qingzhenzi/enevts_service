import { DEFAULT_TERMINAL_BRAND } from '../../shared/terminal'
import { userFacingMessage } from './format'

export type FaceClientMode = 'identify' | 'verify'
export type FaceFlowKind = FaceClientMode | 'enroll'
export type FaceClientDirection = 'in' | 'out' | 'sign'
export type FaceFrameMode = 'off' | 'optional' | 'required'

export interface FaceClientDeviceMeta {
  faceMode?: string
  faceGroup?: string
  frameMode?: string
  securityLevel?: string
  [key: string]: unknown
}

export interface FaceClientConfig {
  version: 1
  label: string
  deviceToken: string
  hmacSecret: string
  mode: FaceClientMode
  personUid: string
  direction: FaceClientDirection
  cameraId: string
  devicePublicId: string
  deviceName: string
  brandMark: string
  meta: FaceClientDeviceMeta
  registeredAt: string
}

export interface FaceClientRegistrationInput {
  deviceToken: string
  hmacSecret: string
  mode?: FaceClientMode
  personUid?: string
  direction?: FaceClientDirection
  cameraId?: string
}

export interface FaceChallenge {
  kind: FaceFlowKind
  ticket: string
  challengeId: string
  faceServiceUrl: string
  frameMode: FaceFrameMode
  minFrames: number
  minConsistent: number
  securityLevel: 'L1' | 'L2'
}

export class FaceClientError extends Error {
  status?: number
  code?: string
  traceId?: string

  constructor(message: string, options: { status?: number, code?: string, traceId?: string } = {}) {
    super(message)
    this.name = 'FaceClientError'
    this.status = options.status
    this.code = options.code
    this.traceId = options.traceId
  }
}

const STORAGE_KEY = 'enevts.face-client.v1'
const REQUEST_TIMEOUT_MS = 10_000

function asMeta(value: unknown): FaceClientDeviceMeta {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as FaceClientDeviceMeta
    : {}
}

function normalizeMode(value: unknown): FaceClientMode {
  return value === 'verify' ? 'verify' : 'identify'
}

function normalizeDirection(value: unknown): FaceClientDirection {
  return value === 'out' ? 'out' : value === 'sign' ? 'sign' : 'in'
}

export function loadFaceClientConfig(): FaceClientConfig | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<FaceClientConfig>
    if (!parsed || typeof parsed !== 'object') return null
    if (typeof parsed.deviceToken !== 'string' || typeof parsed.hmacSecret !== 'string') return null
    if (!parsed.deviceToken || !parsed.hmacSecret) return null
    return {
      version: 1,
      label: typeof parsed.label === 'string' && parsed.label.trim() ? parsed.label.trim() : '刷脸终端',
      deviceToken: parsed.deviceToken,
      hmacSecret: parsed.hmacSecret,
      mode: normalizeMode(parsed.mode),
      personUid: typeof parsed.personUid === 'string' ? parsed.personUid : '',
      direction: normalizeDirection(parsed.direction),
      cameraId: typeof parsed.cameraId === 'string' ? parsed.cameraId : '',
      devicePublicId: typeof parsed.devicePublicId === 'string' ? parsed.devicePublicId : '',
      deviceName: typeof parsed.deviceName === 'string' ? parsed.deviceName : '',
      brandMark: typeof parsed.brandMark === 'string' && parsed.brandMark.trim()
        ? parsed.brandMark.trim()
        : DEFAULT_TERMINAL_BRAND,
      meta: asMeta(parsed.meta),
      registeredAt: typeof parsed.registeredAt === 'string' ? parsed.registeredAt : new Date().toISOString(),
    }
  } catch {
    return null
  }
}

export function saveFaceClientConfig(config: FaceClientConfig) {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config))
  } catch {
    // 存储空间不足/隐私模式：当前会话仍可使用内存中的配置。
  }
}

export function clearFaceClientStorage() {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(STORAGE_KEY)
  } catch {
    // ignore
  }
}

function randomHex(bytes: number) {
  const data = new Uint8Array(bytes)
  crypto.getRandomValues(data)
  return Array.from(data, value => value.toString(16).padStart(2, '0')).join('')
}

function newClientTrace() {
  const traceId = randomHex(16)
  const spanId = randomHex(8)
  return {
    traceId,
    traceparent: `00-${traceId}-${spanId}-01`,
  }
}

function requestTimeoutSignal() {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  }
  const controller = new AbortController()
  setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  return controller.signal
}

function isTimeoutError(error: unknown) {
  const name = (error as any)?.name
  return name === 'TimeoutError' || name === 'AbortError'
}

function responseTraceId(response: Response, fallback: string) {
  const header = response.headers.get('x-request-id')?.trim()
  return header || fallback
}

function toHex(buffer: ArrayBuffer) {
  return Array.from(new Uint8Array(buffer), value => value.toString(16).padStart(2, '0')).join('')
}

async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return toHex(digest)
}

async function hmacHex(secret: string, value: string) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value))
  return toHex(signature)
}

async function readResponse(response: Response) {
  const text = await response.text()
  if (!text) return null
  try {
    return JSON.parse(text) as any
  } catch {
    // 代理/框架的 502/500 HTML 页面不能透传给终端；只标记为非 JSON。
    return { __unparsed: true }
  }
}

function responseError(
  data: any,
  status: number,
  fallback: string,
  unexpected: string,
) {
  const message = userFacingMessage(data?.data?.message, '')
    || userFacingMessage(data?.message, '')
    || userFacingMessage(data?.error?.message, '')
  if (message) return message
  return data?.__unparsed ? `${unexpected}（HTTP ${status}）` : `${fallback} HTTP ${status}`
}

export async function deviceRequest<T = any>(
  config: Pick<FaceClientConfig, 'deviceToken' | 'hmacSecret'>,
  path: string,
  options: { method?: string, body?: unknown } = {},
): Promise<T> {
  if (typeof window === 'undefined' || !globalThis.crypto?.subtle) {
    throw new FaceClientError('当前页面需要通过 HTTPS 或 localhost 访问，浏览器才允许进行设备签名', {
      code: 'insecure_context',
    })
  }

  const method = (options.method ?? 'POST').toUpperCase()
  const rawBody = options.body === undefined ? '' : JSON.stringify(options.body)
  const trace = newClientTrace()
  const headers: Record<string, string> = await createDeviceHeaders(config, method, path, rawBody)
  headers.traceparent = trace.traceparent
  if (rawBody) headers['content-type'] = 'application/json'

  let response: Response
  try {
    response = await fetch(path, {
      method,
      headers,
      body: rawBody || undefined,
      cache: 'no-store',
      signal: requestTimeoutSignal(),
    })
  } catch (err) {
    const timeout = isTimeoutError(err)
    throw new FaceClientError(
      timeout ? `控制面请求超时（${REQUEST_TIMEOUT_MS / 1000} 秒）` : '控制面不可达，请检查网络',
      {
        code: timeout ? 'request_timeout' : 'network_error',
        traceId: trace.traceId,
      },
    )
  }

  const traceId = responseTraceId(response, trace.traceId)
  let data: any
  try {
    data = await readResponse(response)
  } catch (err) {
    const timeout = isTimeoutError(err)
    throw new FaceClientError(
      timeout ? `控制面请求超时（${REQUEST_TIMEOUT_MS / 1000} 秒）` : '控制面响应读取失败',
      {
        code: timeout ? 'request_timeout' : 'network_error',
        traceId,
      },
    )
  }
  if (!response.ok) {
    const code = data?.data?.code ?? data?.code
    throw new FaceClientError(responseError(data, response.status, '控制面返回', '控制面返回异常'), {
      status: response.status,
      code: typeof code === 'string' ? code : undefined,
      traceId,
    })
  }
  if (data && typeof data === 'object' && data.ok === false) {
    const code = data?.data?.code ?? data?.code
    throw new FaceClientError(responseError(data, response.status, '控制面返回', '控制面返回异常'), {
      code: typeof code === 'string' ? code : undefined,
      traceId,
    })
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return { ...data, traceId } as T
  }
  return (data ?? {}) as T
}

export async function createDeviceHeaders(
  config: Pick<FaceClientConfig, 'deviceToken' | 'hmacSecret'>,
  method: string,
  path: string,
  rawBody: string,
) {
  if (!globalThis.crypto?.subtle) {
    throw new FaceClientError('当前浏览器不支持 Web Crypto，请使用较新的浏览器或 HTTPS/localhost 访问', {
      code: 'insecure_context',
    })
  }
  const timestamp = Math.floor(Date.now() / 1000).toString()
  const nonce = randomHex(12)
  const bodyHash = await sha256Hex(rawBody)
  const signature = await hmacHex(
    config.hmacSecret,
    [method.toUpperCase(), path, timestamp, nonce, bodyHash].join('\n'),
  )
  return {
    authorization: `Bearer ${config.deviceToken}`,
    'x-timestamp': timestamp,
    'x-nonce': nonce,
    'x-signature': signature,
  }
}

function decodeJwtPayload(token: string): Record<string, any> | null {
  const part = token.split('.')[1]
  if (!part) return null
  try {
    const normalized = part.replace(/-/g, '+').replace(/_/g, '/')
    const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4)
    const binary = atob(padded)
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0))
    const parsed = JSON.parse(new TextDecoder().decode(bytes))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function integerInRange(value: unknown, fallback: number, min: number, max: number) {
  const number = Number(value)
  if (!Number.isInteger(number) || number < min || number > max) return fallback
  return number
}

function challengeFromResponse(kind: FaceFlowKind, data: any): FaceChallenge {
  const ticket = typeof data?.ticket === 'string' ? data.ticket : ''
  const faceServiceUrl = typeof data?.faceServiceUrl === 'string' ? data.faceServiceUrl : ''
  if (!ticket || !faceServiceUrl) {
    throw new FaceClientError('控制面返回的票据信息不完整', { code: 'bad_challenge' })
  }
  const claims = decodeJwtPayload(ticket) ?? {}
  const frameMode: FaceFrameMode = claims.frameMode === 'required' || claims.frameMode === 'optional'
    ? claims.frameMode
    : 'off'
  const minFrames = frameMode === 'off'
    ? 1
    : integerInRange(claims.minFrames, 6, 2, 12)
  const minConsistent = Math.min(
    integerInRange(claims.minConsistent, 4, 1, 12),
    minFrames,
  )
  return {
    kind,
    ticket,
    challengeId: typeof data.challengeId === 'string' ? data.challengeId : '',
    faceServiceUrl: faceServiceUrl.replace(/\/+$/, ''),
    frameMode,
    minFrames,
    minConsistent,
    securityLevel: claims.level === 'L2' ? 'L2' : 'L1',
  }
}

/**
 * 只填令牌时自动拉取密钥：仅限时临时终端令牌可换回密钥（服务端 bootstrap-temp 口），
 * 正式设备令牌必须同时持有密钥。拉取后仍走常规 HMAC 签名注册。
 */
async function pullTempTerminalSecret(deviceToken: string): Promise<string> {
  let response: Response
  try {
    response = await fetch('/api/device/face/bootstrap-temp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${deviceToken}`,
      },
      body: '{}',
      cache: 'no-store',
      signal: requestTimeoutSignal(),
    })
  }
  catch {
    throw new FaceClientError('自动拉取 HMAC 密钥失败（控制面不可达或超时），请改填密钥后重试')
  }
  const data = await response.json().catch(() => null) as { secret?: unknown } | null
  if (response.ok && typeof data?.secret === 'string' && data.secret) return data.secret
  throw new FaceClientError('未填写 HMAC 密钥，且该令牌无法自动拉取密钥（仅限时临时终端令牌可自动拉取；正式设备请同时填写密钥）', {
    status: response.status,
  })
}

export async function registerFaceClient(input: FaceClientRegistrationInput): Promise<FaceClientConfig> {
  const deviceToken = input.deviceToken.trim()
  let hmacSecret = input.hmacSecret.trim()
  if (!deviceToken) {
    throw new FaceClientError('设备 Token 和 HMAC 密钥都要填写')
  }
  if (!hmacSecret) hmacSecret = await pullTempTerminalSecret(deviceToken)
  const mode = input.mode ?? 'identify'
  const personUid = (input.personUid ?? '').trim()
  if (mode === 'verify' && !personUid) {
    throw new FaceClientError('1:1 核验模式需要填写人员 UID')
  }

  const heartbeat = await deviceRequest<{
    device?: { publicId?: string, name?: string, meta?: unknown }
    config?: { brandMark?: string }
  }>(
    { deviceToken, hmacSecret },
    '/api/device/heartbeat',
  )
  const device = heartbeat?.device ?? {}
  const meta = asMeta(device.meta)
  if (mode === 'identify' && meta.faceMode === 'verify') {
    throw new FaceClientError('该设备在后台的人脸模式是“仅 1:1 核验”。请到后台「设备」详情把人脸模式改为“仅 1:N”或“1:1 + 1:N”，或者把这里切换为 1:1 并填写人员 UID', {
      code: 'device_verify_only',
    })
  }
  if (mode === 'identify' && meta.securityLevel === 'L2') {
    throw new FaceClientError('L2 设备只允许 1:1 核验，请切换识别模式', { code: 'l2_verify_only' })
  }

  const deviceName = typeof device.name === 'string' ? device.name : ''
  const devicePublicId = typeof device.publicId === 'string' ? device.publicId : ''
  const brandMark = typeof heartbeat?.config?.brandMark === 'string' && heartbeat.config.brandMark.trim()
    ? heartbeat.config.brandMark.trim()
    : DEFAULT_TERMINAL_BRAND
  const config: FaceClientConfig = {
    version: 1,
    // 显示名称由后台设备名称决定，浏览器只保存一份快照用于离线显示。
    label: deviceName || devicePublicId || '刷脸终端',
    deviceToken,
    hmacSecret,
    mode,
    personUid,
    direction: normalizeDirection(input.direction),
    cameraId: input.cameraId?.trim() ?? '',
    devicePublicId,
    deviceName,
    brandMark,
    meta,
    registeredAt: new Date().toISOString(),
  }
  saveFaceClientConfig(config)
  return config
}

export async function requestFaceChallenge(config: FaceClientConfig): Promise<FaceChallenge> {
  if (config.mode === 'verify') {
    const personUid = config.personUid.trim()
    if (!personUid) throw new FaceClientError('1:1 核验模式需要先配置人员 UID')
    const data = await deviceRequest(config, '/api/device/face/verify-challenge', {
      body: { personUid },
    })
    return challengeFromResponse('verify', data)
  }

  const data = await deviceRequest(config, '/api/device/face/identify-challenge')
  return challengeFromResponse('identify', data)
}

export async function requestFaceEnrollChallenge(
  config: FaceClientConfig,
  code: string,
): Promise<FaceChallenge> {
  const normalized = code.trim()
  if (!normalized) throw new FaceClientError('请输入登记码')
  if (normalized.length > 32) throw new FaceClientError('登记码不能超过 32 个字符')
  const data = await deviceRequest(config, '/api/device/face/enroll-ticket', {
    body: { code: normalized },
  })
  return challengeFromResponse('enroll', data)
}

async function postFaceFrames(challenge: FaceChallenge, frames: string[]) {
  if (!frames.length) throw new FaceClientError('没有采集到人脸画面')

  const facePath = challenge.kind === 'verify'
    ? '/v1/verify'
    : challenge.kind === 'enroll'
      ? '/v1/enroll'
      : '/v1/identify'
  const faceBody = challenge.frameMode === 'off'
    ? { image: frames[0] }
    : { images: frames }

  let url: URL
  try {
    url = new URL(`${challenge.faceServiceUrl}${facePath}`, window.location.origin)
  } catch {
    throw new FaceClientError('人脸服务地址无效', { code: 'bad_face_service_url' })
  }
  if (url.origin !== window.location.origin) {
    throw new FaceClientError(
      '人脸服务地址与当前页面不同源，浏览器无法直连；请将 FACE_DEVICE_URL 配置为当前域名下的 /face',
      { code: 'face_service_cross_origin' },
    )
  }

  const trace = newClientTrace()
  let response: Response
  try {
    response = await fetch(url.href, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${challenge.ticket}`,
        'content-type': 'application/json',
        'x-request-id': trace.traceId,
      },
      body: JSON.stringify(faceBody),
      cache: 'no-store',
      signal: requestTimeoutSignal(),
    })
  } catch (err) {
    const timeout = isTimeoutError(err)
    throw new FaceClientError(
      timeout ? `人脸服务请求超时（${REQUEST_TIMEOUT_MS / 1000} 秒）` : '人脸服务不可达，请检查网络',
      {
        code: timeout ? 'face_service_timeout' : 'face_service_unreachable',
        traceId: trace.traceId,
      },
    )
  }
  const traceId = responseTraceId(response, trace.traceId)
  let data: any
  try {
    data = await readResponse(response)
  } catch (err) {
    const timeout = isTimeoutError(err)
    throw new FaceClientError(
      timeout ? `人脸服务请求超时（${REQUEST_TIMEOUT_MS / 1000} 秒）` : '人脸服务响应读取失败',
      {
        code: timeout ? 'face_service_timeout' : 'face_service_unreachable',
        traceId,
      },
    )
  }
  if (!response.ok) {
    const code = data?.error?.code ?? data?.code
    throw new FaceClientError(responseError(data, response.status, '人脸服务返回', '人脸服务返回异常'), {
      status: response.status,
      code: typeof code === 'string' ? code : undefined,
      traceId,
    })
  }
  const receipt = typeof data?.receipt === 'string' ? data.receipt : ''
  if (!receipt) {
    throw new FaceClientError('人脸服务未返回 receipt', { code: 'face_missing_receipt', traceId })
  }
  return receipt
}

export async function submitFaceRecognition(
  config: FaceClientConfig,
  challenge: FaceChallenge,
  frames: string[],
) {
  const receipt = await postFaceFrames(challenge, frames)

  const resultPath = challenge.kind === 'verify'
    ? '/api/device/face/verify-result'
    : '/api/device/face/identify-result'
  return deviceRequest<{
    ok?: boolean
    verified?: boolean
    decision?: string
    person?: { uid?: string, name?: string } | null
    traceId?: string
  }>(config, resultPath, { body: { receipt } })
}

export async function submitFaceEnrollment(
  config: FaceClientConfig,
  challenge: FaceChallenge,
  frames: string[],
) {
  const receipt = await postFaceFrames(challenge, frames)
  return deviceRequest<{
    ok?: boolean
    enrolled?: boolean
    verified?: boolean
    decision?: string
    person?: { uid?: string, name?: string } | null
    traceId?: string
  }>(config, '/api/device/face/enroll-result', { body: { receipt } })
}

export async function recordFaceCheckin(
  config: FaceClientConfig,
  input: {
    personUid: string
    challengeId: string
    kind: FaceClientMode
    decision: string
    securityLevel: 'L1' | 'L2'
    direction?: FaceClientDirection
  },
) {
  const direction = input.direction ?? config.direction
  const clientEventId = input.challengeId || crypto.randomUUID()
  return deviceRequest<{
    ok: boolean
    eventId: number | null
    deduplicated: boolean
    alreadyScanned?: boolean
    slot?: { key: string, label: string, startTime: string, endTime: string }
    message?: string
    direction: FaceClientDirection | null
  }>(config, '/api/device/events', {
    body: {
      personUid: input.personUid,
      occurredAt: new Date().toISOString(),
      clientEventId,
      direction,
      meta: {
        method: 'face',
        mode: input.kind,
        decision: input.decision,
        securityLevel: input.securityLevel,
        source: 'browser-face-terminal',
      },
    },
  })
}
