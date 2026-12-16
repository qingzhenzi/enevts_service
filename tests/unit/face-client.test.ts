import { createHash, createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  checkinRemainingMs,
  createDeviceHeaders,
  loadFaceClientConfig,
  markFaceClientCheckin,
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

  it('persists per-browser config and enforces a one-minute per-person cooldown', () => {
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
      meta: {},
      registeredAt: new Date().toISOString(),
    }
    saveFaceClientConfig(config)
    expect(loadFaceClientConfig()).toEqual(config)

    const at = 1_000_000
    markFaceClientCheckin('U1', at)
    expect(checkinRemainingMs('U1', at + 30_000)).toBe(30_000)
    expect(checkinRemainingMs('U1', at + 60_000)).toBe(0)
    expect(checkinRemainingMs('U2', at + 1_000)).toBe(0)
  })
})
