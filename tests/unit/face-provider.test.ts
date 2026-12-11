import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createProvider, FaceProviderError } from '../../face-service/src/provider'

const jpeg = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(100, 0x11),
])

let server: Server
let engineUrl = ''
let lastAuth = ''
let lastBody: any = null
let nextResponse: Record<string, unknown> | null = null

function defaultResponse() {
  return {
    embedding: Array.from({ length: 64 }, (_, i) => (i % 7) - 3),
    dim: 64,
    liveness: { score: 0.91 },
    model: 'test-engine',
  }
}

beforeAll(async () => {
  server = createServer((req, res) => {
    lastAuth = String(req.headers.authorization ?? '')

    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      lastBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(nextResponse ?? defaultResponse()))
    })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  engineUrl = `http://127.0.0.1:${address.port}`
})

afterEach(() => {
  nextResponse = null
})

afterAll(() => new Promise<void>(resolve => server.close(() => resolve())))

function provider(overrides: Record<string, unknown> = {}) {
  return createProvider({
    provider: 'http',
    engineUrl,
    engineToken: 'engine-token',
    engineTimeoutMs: 2_000,
    livenessThreshold: 0.5,
    ...overrides,
  } as any)
}

describe('http face provider', () => {
  it('normalizes the engine embedding and forwards auth', async () => {
    const result = await (provider() as any).analyze({ image: jpeg, mime: 'image/jpeg', purpose: 'verify' })

    expect(lastAuth).toBe('Bearer engine-token')
    expect(lastBody.purpose).toBe('verify')
    expect(lastBody.mime).toBe('image/jpeg')
    expect(result.dim).toBe(64)
    expect(result.model).toBe('test-engine')
    expect(result.liveness.passed).toBe(true)
    expect(Math.hypot(...result.embedding)).toBeCloseTo(1, 8)
    // 旧引擎不返回 quality/modelFamily/engineVersion 时，这些字段必须缺省
    expect(result.quality).toBeUndefined()
    expect(result.modelFamily).toBeUndefined()
    expect(result.engineVersion).toBeUndefined()
  })

  it('parses quality, modelFamily, and engineVersion from the engine', async () => {
    nextResponse = {
      ...defaultResponse(),
      quality: { passed: false, score: 0.32, blur: 0.5 },
      modelFamily: 'seetaface6',
      engineVersion: '6.0.0-test',
    }

    const result = await (provider() as any).analyze({ image: jpeg, mime: 'image/jpeg', purpose: 'enroll' })

    expect(result.quality).toEqual({ passed: false, score: 0.32 })
    expect(result.modelFamily).toBe('seetaface6')
    expect(result.engineVersion).toBe('6.0.0-test')
  })

  it('accepts snake_case aliases from older engines', async () => {
    nextResponse = {
      ...defaultResponse(),
      model_family: 'seetaface6',
      engine_version: '6.0.0-legacy',
    }

    const result = await (provider() as any).analyze({ image: jpeg, mime: 'image/jpeg', purpose: 'verify' })

    expect(result.modelFamily).toBe('seetaface6')
    expect(result.engineVersion).toBe('6.0.0-legacy')
  })

  it('ignores quality when the engine did not decide passed explicitly', async () => {
    nextResponse = { ...defaultResponse(), quality: { score: 0.2 } }

    const result = await (provider() as any).analyze({ image: jpeg, mime: 'image/jpeg', purpose: 'verify' })

    expect(result.quality).toBeUndefined()
  })

  it('rejects a dim that disagrees with the embedding length', async () => {
    nextResponse = { ...defaultResponse(), dim: 128 }

    await expect((provider() as any).analyze({
      image: jpeg,
      mime: 'image/jpeg',
      purpose: 'verify',
    })).rejects.toMatchObject({ code: 'engine_bad_response' })
  })

  it('rejects non-image payloads before calling the engine', async () => {
    await expect((provider() as any).analyze({
      image: Buffer.from('not an image'),
      mime: 'image/jpeg',
      purpose: 'verify',
    })).rejects.toBeInstanceOf(FaceProviderError)
  })

  it('maps an unavailable engine to a retryable error', async () => {
    const down = createServer((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '5' })
      res.end(JSON.stringify({ error: { code: 'overloaded', message: 'busy' } }))
    })
    await new Promise<void>(resolve => down.listen(0, '127.0.0.1', resolve))
    const downUrl = `http://127.0.0.1:${(down.address() as AddressInfo).port}`

    try {
      const downProvider = createProvider({
        provider: 'http',
        engineUrl: downUrl,
        engineToken: '',
        engineTimeoutMs: 2_000,
        livenessThreshold: 0.5,
      } as any)

      await expect((downProvider as any).analyze({
        image: jpeg,
        mime: 'image/jpeg',
        purpose: 'verify',
      })).rejects.toMatchObject({ code: 'engine_unavailable' })
    } finally {
      await new Promise<void>(resolve => down.close(() => resolve()))
    }
  })

  it('maps engine no_face to a 422-style provider error', async () => {
    const noFace = createServer((_req, res) => {
      res.writeHead(422, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'no_face', message: 'no face' } }))
    })
    await new Promise<void>(resolve => noFace.listen(0, '127.0.0.1', resolve))
    const noFaceUrl = `http://127.0.0.1:${(noFace.address() as AddressInfo).port}`

    try {
      const noFaceProvider = createProvider({
        provider: 'http',
        engineUrl: noFaceUrl,
        engineToken: '',
        engineTimeoutMs: 2_000,
        livenessThreshold: 0.5,
      } as any)

      await expect((noFaceProvider as any).analyze({
        image: jpeg,
        mime: 'image/jpeg',
        purpose: 'verify',
      })).rejects.toMatchObject({ code: 'engine_no_face' })
    } finally {
      await new Promise<void>(resolve => noFace.close(() => resolve()))
    }
  })
})
