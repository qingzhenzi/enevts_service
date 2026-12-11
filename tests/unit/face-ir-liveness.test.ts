import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  createIrLivenessProvider,
  IrLivenessError,
  parseIrLivenessResult,
  type IrLivenessProvider,
} from '../../face-service/src/ir-liveness'

const rgb = Buffer.from('RGB-IMAGE-FOR-IR-UNIT-TEST')
const ir = Buffer.from('IR-IMAGE-FOR-IR-UNIT-TEST')

let server: Server
let baseUrl = ''
let nextResponse: unknown = { passed: true, score: 0.93, reason: 'real_face' }
let responseStatus = 200
let responseDelayMs = 0
let requestCount = 0
let lastRequest: { method?: string, path?: string, auth?: string, body?: any } = {}

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      requestCount += 1
      let parsed: unknown = null
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        parsed = null
      }
      lastRequest = {
        method: req.method,
        path: req.url,
        auth: String(req.headers.authorization ?? ''),
        body: parsed,
      }

      const respond = () => {
        if (res.destroyed) return
        res.writeHead(responseStatus, { 'content-type': 'application/json' })
        res.end(JSON.stringify(nextResponse))
      }
      if (responseDelayMs > 0) setTimeout(respond, responseDelayMs)
      else respond()
    })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(() => {
  nextResponse = { passed: true, score: 0.93, reason: 'real_face' }
  responseStatus = 200
  responseDelayMs = 0
  requestCount = 0
  lastRequest = {}
})

afterAll(() => new Promise<void>((resolve) => {
  server.closeAllConnections()
  server.close(() => resolve())
}))

function provider(overrides: {
  url?: string | null
  token?: string | null
  timeoutMs?: number
} = {}): IrLivenessProvider {
  return createIrLivenessProvider({
    irLivenessUrl: overrides.url === undefined ? baseUrl : overrides.url,
    irLivenessToken: overrides.token === undefined ? 'ir-token' : overrides.token,
    irLivenessTimeoutMs: overrides.timeoutMs ?? 2_000,
  })
}

describe('IR liveness provider', () => {
  it('is explicitly not configured without a URL and never calls a mock', async () => {
    const notConfigured = createIrLivenessProvider({ irLivenessUrl: null, irLivenessToken: 'ir-token' })

    expect(notConfigured.configured).toBe(false)
    await expect(notConfigured.check({ rgb, ir, mime: 'image/jpeg' }))
      .rejects.toMatchObject({ code: 'ir_not_configured' })
    expect(requestCount).toBe(0)
  })

  it('posts RGB+IR as base64 to /v1/ir-liveness with the bearer token', async () => {
    // 结尾多余斜杠应被规范化，避免请求到 //v1/ir-liveness
    const result = await provider({ url: `${baseUrl}/` }).check({ rgb, ir, mime: 'image/png' })

    expect(requestCount).toBe(1)
    expect(lastRequest.method).toBe('POST')
    expect(lastRequest.path).toBe('/v1/ir-liveness')
    expect(lastRequest.auth).toBe('Bearer ir-token')
    expect(lastRequest.body).toEqual({
      rgb: rgb.toString('base64'),
      ir: ir.toString('base64'),
      mime: 'image/png',
    })
    expect(result).toEqual({ passed: true, score: 0.93, reason: 'real_face' })
  })

  it('omits the authorization header when no token is configured', async () => {
    await provider({ token: null }).check({ rgb, ir, mime: 'image/jpeg' })
    expect(lastRequest.auth).toBe('')
  })

  it('keeps the optional provider field for audit', async () => {
    nextResponse = { passed: false, score: 0.12, reason: 'print_attack', provider: 'vendor-ir-v1' }

    const result = await provider().check({ rgb, ir, mime: 'image/jpeg' })

    expect(result).toEqual({
      passed: false,
      score: 0.12,
      reason: 'print_attack',
      provider: 'vendor-ir-v1',
    })
  })

  it('returns the provider verdict even when it rejects the person', async () => {
    nextResponse = { passed: false, score: 0, reason: 'screen_attack' }

    const result = await provider().check({ rgb, ir, mime: 'image/jpeg' })

    expect(result.passed).toBe(false)
    expect(result.reason).toBe('screen_attack')
  })
})

describe('IR liveness response validation', () => {
  const invalid: Array<[string, unknown]> = [
    ['non-object body', []],
    ['missing passed', { score: 0.9, reason: 'real_face' }],
    ['string passed', { passed: 'true', score: 0.9, reason: 'real_face' }],
    ['missing score', { passed: true, reason: 'real_face' }],
    ['string score', { passed: true, score: '0.9', reason: 'real_face' }],
    ['non-finite score', { passed: true, score: null, reason: 'real_face' }],
    ['score above 1', { passed: true, score: 1.5, reason: 'real_face' }],
    ['score below 0', { passed: true, score: -0.1, reason: 'real_face' }],
    ['missing reason', { passed: true, score: 0.9 }],
    ['blank reason', { passed: true, score: 0.9, reason: '   ' }],
    ['oversized reason', { passed: true, score: 0.9, reason: 'x'.repeat(129) }],
  ]

  it.each(invalid)('rejects a %s', (_label, body) => {
    let error: unknown
    try {
      parseIrLivenessResult(body)
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(IrLivenessError)
    expect(error).toMatchObject({ code: 'ir_bad_response' })
  })

  it('rejects a non-JSON success body through check()', async () => {
    nextResponse = 'not-an-object'

    await expect(provider().check({ rgb, ir, mime: 'image/jpeg' }))
      .rejects.toMatchObject({ code: 'ir_bad_response' })
  })
})

describe('IR liveness failure mapping', () => {
  it.each([
    [401, 'ir_auth_failed'],
    [403, 'ir_auth_failed'],
    [429, 'ir_unavailable'],
    [500, 'ir_unavailable'],
    [503, 'ir_unavailable'],
    [504, 'ir_timeout'],
    [400, 'ir_error'],
  ])('maps HTTP %i to %s', async (status, code) => {
    responseStatus = status
    nextResponse = { error: { code: 'provider_error' } }

    await expect(provider().check({ rgb, ir, mime: 'image/jpeg' })).rejects.toMatchObject({ code })
  })

  it('maps a slow provider to ir_timeout', async () => {
    responseDelayMs = 300

    await expect(provider({ timeoutMs: 50 }).check({ rgb, ir, mime: 'image/jpeg' }))
      .rejects.toMatchObject({ code: 'ir_timeout' })
  })

  it('maps an unreachable provider to ir_unreachable', async () => {
    // 先占一个端口再关掉，保证是“连接被拒绝”而不是 DNS/路由问题
    const dead = createServer()
    await new Promise<void>(resolve => dead.listen(0, '127.0.0.1', resolve))
    const port = (dead.address() as AddressInfo).port
    await new Promise<void>(resolve => dead.close(() => resolve()))

    const deadProvider = createIrLivenessProvider({
      irLivenessUrl: `http://127.0.0.1:${port}`,
      irLivenessTimeoutMs: 1_000,
    })

    await expect(deadProvider.check({ rgb, ir, mime: 'image/jpeg' }))
      .rejects.toMatchObject({ code: 'ir_unreachable' })
  })

  it('never leaks image bytes in error messages', async () => {
    responseStatus = 500
    nextResponse = { error: { code: 'boom' } }

    let error: unknown
    try {
      await provider().check({ rgb, ir, mime: 'image/jpeg' })
    } catch (err) {
      error = err
    }

    expect(error).toBeInstanceOf(IrLivenessError)
    const message = (error as Error).message
    expect(message).not.toContain(rgb.toString('base64'))
    expect(message).not.toContain(ir.toString('base64'))
    expect(message).not.toContain(rgb.toString('utf8'))
    expect(message).not.toContain('base64')
  })
})
