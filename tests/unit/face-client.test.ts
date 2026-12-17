import { createHash, createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createDeviceHeaders,
  deviceRequest,
  loadFaceClientConfig,
  saveFaceClientConfig,
} from '../../app/utils/face-client'

function memoryStorage() {
  const data = new Map<string, string>()
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('browser face client protocol', () => {
  it('signs device requests exactly like the control plane expects', async () => {
    const rawBody = JSON.stringify({ personUid: 'DEMO-001' })
    const headers = await createDeviceHeaders(
      { deviceToken: 'evt_test', hmacSecret: 'test-secret' },
      'post',
      '/api/device/face/verify-challenge',
      rawBody,
    )
    const bodyHash = createHash('sha256').update(rawBody, 'utf8').digest('hex')
    const payload = [
      'POST',
      '/api/device/face/verify-challenge',
      headers['x-timestamp'],
      headers['x-nonce'],
      bodyHash,
    ].join('\n')
    const expected = createHmac('sha256', 'test-secret').update(payload, 'utf8').digest('hex')
    expect(headers.authorization).toBe('Bearer evt_test')
    expect(headers['x-signature']).toBe(expected)
    expect(headers['x-timestamp']).toMatch(/^\d{10}$/)
    expect(headers['x-nonce']).toMatch(/^[0-9a-f]{24}$/)
  })

  it('persists per-browser config', () => {
    const storage = memoryStorage()
    vi.stubGlobal('window', { localStorage: storage })

    const config = {
      version: 1 as const,
      label: '大厅终端',
      deviceToken: 'evt_test',
      hmacSecret: 'test-secret',
      mode: 'identify' as const,
      personUid: '',
      direction: 'in' as const,
      cameraId: '',
      devicePublicId: 'dev_test',
      deviceName: '测试终端',
      brandMark: 'Powered by QEStudio',
      meta: {},
      registeredAt: new Date().toISOString(),
    }
    saveFaceClientConfig(config)
    expect(loadFaceClientConfig()).toEqual(config)
  })
})


describe('device error responses', () => {
  it('does not expose a proxy/framework HTML error body to the terminal', async () => {
    vi.stubGlobal('window', { localStorage: memoryStorage() })
    vi.stubGlobal('fetch', async () => new Response(
      '<!doctype html><html><body><h1>502 Bad Gateway</h1></body></html>',
      { status: 502, headers: { 'content-type': 'text/html' } },
    ))

    await expect(deviceRequest(
      { deviceToken: 'evt_test', hmacSecret: 'test-secret' },
      '/api/device/test',
    )).rejects.toMatchObject({
      status: 502,
      message: '控制面返回异常（HTTP 502）',
    })
  })

  it('keeps a short JSON error message but hides HTML inside it', async () => {
    vi.stubGlobal('window', { localStorage: memoryStorage() })
    vi.stubGlobal('fetch', async () => new Response(
      JSON.stringify({ statusCode: 500, message: '<html>internal stack trace</html>' }),
      { status: 500, headers: { 'content-type': 'application/json' } },
    ))

    await expect(deviceRequest(
      { deviceToken: 'evt_test', hmacSecret: 'test-secret' },
      '/api/device/test',
    )).rejects.toMatchObject({
      status: 500,
      message: '控制面返回 HTTP 500',
    })
  })
})


describe('client tracing and timeout', () => {
  it('sends a traceparent, a timeout signal, and returns the response trace id', async () => {
    const traceId = 'a'.repeat(32)
    let seen: any
    vi.stubGlobal('window', { localStorage: memoryStorage() })
    vi.stubGlobal('fetch', async (_path: string, init: any) => {
      seen = init
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-request-id': traceId },
      })
    })

    const data = await deviceRequest(
      { deviceToken: 'evt_test', hmacSecret: 'test-secret' },
      '/api/device/test',
    ) as any

    expect(seen.headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    expect(seen.signal).toBeInstanceOf(AbortSignal)
    expect(seen.signal.aborted).toBe(false)
    expect(data.traceId).toBe(traceId)
  })

  it('turns a timed-out request into a short traceable error', async () => {
    vi.stubGlobal('window', { localStorage: memoryStorage() })
    vi.stubGlobal('fetch', async () => {
      throw new DOMException('The operation was aborted', 'TimeoutError')
    })

    await expect(deviceRequest(
      { deviceToken: 'evt_test', hmacSecret: 'test-secret' },
      '/api/device/test',
    )).rejects.toMatchObject({
      code: 'request_timeout',
      message: '控制面请求超时（10 秒）',
      traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
    })
  })

  it('exposes the server trace id when a device request is rejected', async () => {
    const traceId = 'b'.repeat(32)
    vi.stubGlobal('window', { localStorage: memoryStorage() })
    vi.stubGlobal('fetch', async () => new Response(
      JSON.stringify({ message: '<html>internal stack</html>' }),
      { status: 500, headers: { 'content-type': 'application/json', 'x-request-id': traceId } },
    ))

    await expect(deviceRequest(
      { deviceToken: 'evt_test', hmacSecret: 'test-secret' },
      '/api/device/test',
    )).rejects.toMatchObject({
      status: 500,
      message: '控制面返回 HTTP 500',
      traceId,
    })
  })
})
