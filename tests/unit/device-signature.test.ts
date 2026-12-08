import { describe, expect, it } from 'vitest'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { signaturePayload, verifyDeviceSignature } from '../../server/utils/device-signature'

const secret = 'evt_hmac_test_secret'
const path = '/api/device/events'
const method = 'POST'

function makeEvent(headers: Record<string, string>) {
  return {
    method,
    path,
    node: { req: { headers } },
  } as any
}

function sign(timestamp: string, nonce: string, body = '', targetPath = path) {
  const bodyHash = createHash('sha256').update(body).digest('hex')
  const payload = `${method}\n${targetPath}\n${timestamp}\n${nonce}\n${bodyHash}`
  return createHmac('sha256', secret).update(payload).digest('hex')
}

function headersFor(timestamp: string, nonce: string, body = '', signature?: string) {
  return {
    'x-timestamp': timestamp,
    'x-nonce': nonce,
    'x-signature': signature ?? sign(timestamp, nonce, body),
  }
}

describe('device signature', () => {
  it('builds the documented canonical payload', () => {
    const event = makeEvent({})
    const payload = signaturePayload(event, '1700000000', 'nonce1234', '{"a":1}')
    const bodyHash = createHash('sha256').update('{"a":1}').digest('hex')

    expect(payload).toBe(`POST\n${path}\n1700000000\nnonce1234\n${bodyHash}`)
  })

  it('accepts a valid signature', () => {
    const timestamp = String(Math.floor(Date.now() / 1000))
    const nonce = randomBytes(8).toString('hex')
    const body = '{"personUid":"E1"}'

    expect(verifyDeviceSignature(makeEvent(headersFor(timestamp, nonce, body)), 1, secret, body)).toBe(true)
  })

  it('rejects replay of the same nonce', () => {
    const timestamp = String(Math.floor(Date.now() / 1000))
    const nonce = randomBytes(8).toString('hex')
    const headers = headersFor(timestamp, nonce)

    expect(verifyDeviceSignature(makeEvent(headers), 2, secret, '')).toBe(true)
    expect(verifyDeviceSignature(makeEvent(headers), 2, secret, '')).toBe(false)
  })

  it('rejects stale timestamps outside the window', () => {
    const timestamp = String(Math.floor(Date.now() / 1000) - 10_000)
    const nonce = randomBytes(8).toString('hex')

    expect(verifyDeviceSignature(makeEvent(headersFor(timestamp, nonce)), 1, secret, '')).toBe(false)
  })

  it('rejects a tampered body', () => {
    const timestamp = String(Math.floor(Date.now() / 1000))
    const nonce = randomBytes(8).toString('hex')
    const headers = headersFor(timestamp, nonce, '{"a":1}')

    expect(verifyDeviceSignature(makeEvent(headers), 1, secret, '{"a":2}')).toBe(false)
  })

  it('rejects malformed headers', () => {
    expect(verifyDeviceSignature(makeEvent({}), 1, secret, '')).toBe(false)
    expect(verifyDeviceSignature(makeEvent({ 'x-timestamp': 'bad', 'x-nonce': 'n'.repeat(8), 'x-signature': 'f'.repeat(64) }), 1, secret, '')).toBe(false)
  })
})
