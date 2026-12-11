import { describe, expect, it } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import {
  FaceProtocolError,
  FACE_DEFAULT_BURST_MIN_CONSISTENT,
  FACE_DEFAULT_BURST_MIN_FRAMES,
  FACE_NIL_SUBJECT,
  faceFrameModeOf,
  faceIrModeOf,
  faceMinConsistentOf,
  faceMinFramesOf,
  faceSecurityLevelOf,
  generateEnrollCode,
  generateFaceKeyPair,
  hashEnrollCode,
  isFrameConsensusSatisfied,
  issueFaceAdminRequest,
  issueFaceResult,
  issueFaceTicket,
  loadFacePrivateKey,
  loadFacePublicKey,
  normalizeEnrollCode,
  signJws,
  verifyFaceAdminRequest,
  verifyFaceResult,
  verifyFaceTicket,
} from '../../shared/face-protocol'

const control = generateFaceKeyPair()
const face = generateFaceKeyPair()
const controlPrivate = loadFacePrivateKey(control.privateKey)
const ticketPublic = loadFacePublicKey(control.publicKey)
const facePrivate = loadFacePrivateKey(face.privateKey)
const resultPublic = loadFacePublicKey(face.publicKey)

const subject = '11111111-1111-4111-8111-111111111111'

function nowSec() {
  return Math.floor(Date.now() / 1000)
}

function ticket(overrides: Partial<Parameters<typeof issueFaceTicket>[0]> = {}) {
  const now = nowSec()
  return issueFaceTicket({
    sub: subject,
    jti: 'ticket-jti-0000000001',
    challenge: 'challenge-00000001',
    purpose: 'verify',
    dev: 'dev_front_01',
    nonce: 'nonce-0000000000000001',
    iat: now,
    exp: now + 60,
    ...overrides,
  }, controlPrivate, 'test-ticket')
}

describe('face protocol', () => {
  it('round-trips a ticket', () => {
    const claims = verifyFaceTicket(ticket(), ticketPublic, { kid: 'test-ticket' })
    expect(claims.sub).toBe(subject)
    expect(claims.purpose).toBe('verify')
  })

  it('rejects a tampered signature', () => {
    const token = ticket()
    const [h, p, s] = token.split('.')
    const signature = Buffer.from(s!, 'base64url')
    signature[0] ^= 0xff
    const tampered = `${h}.${p}.${signature.toString('base64url')}`
    expect(() => verifyFaceTicket(tampered, ticketPublic)).toThrow(FaceProtocolError)
  })

  it('rejects a token signed by the wrong key', () => {
    const token = ticket()
    expect(() => verifyFaceTicket(token, resultPublic)).toThrow(/签名无效/)
  })

  it('rejects expired and future tickets', () => {
    const now = nowSec()
    const expired = ticket({ iat: now - 120, exp: now - 60 })
    expect(() => verifyFaceTicket(expired, ticketPublic)).toThrow(/已过期/)

    const future = ticket({ iat: now + 120, exp: now + 180 })
    expect(() => verifyFaceTicket(future, ticketPublic)).toThrow(/尚未生效/)
  })

  it('rejects an audience mismatch', () => {
    const now = nowSec()
    const token = signJws({
      iss: 'enevts-control-plane',
      aud: 'some-other-service',
      sub: subject,
      jti: 'ticket-jti-0000000001',
      challenge: 'challenge-00000001',
      purpose: 'verify',
      dev: 'dev_front_01',
      nonce: 'nonce-0000000000000001',
      iat: now,
      exp: now + 60,
      v: 1,
    }, controlPrivate)

    expect(() => verifyFaceTicket(token, ticketPublic)).toThrow(/接收方/)
  })

  it('rejects a ticket ttl over the limit', () => {
    const now = nowSec()
    const token = ticket({ iat: now, exp: now + 3600 })
    expect(() => verifyFaceTicket(token, ticketPublic)).toThrow(/有效期/)
  })

  it('round-trips a result and enforces binding', () => {
    const result = issueFaceResult({
      sub: subject,
      jti: 'ticket-jti-0000000001',
      challenge: 'challenge-00000001',
      purpose: 'verify',
      dev: 'dev_front_01',
      nonce: 'nonce-0000000000000001',
      outcome: 'match',
      liveness: true,
      templateVersion: 7,
      model: 'mock',
      iat: nowSec(),
      exp: nowSec() + 60,
    }, facePrivate, 'test-result')

    const claims = verifyFaceResult(result, resultPublic, { kid: 'test-result' })
    expect(claims.outcome).toBe('match')
    expect(claims.templateVersion).toBe(7)
  })

  it('carries L2 level/irMode on tickets and receipts', () => {
    const now = nowSec()
    const l2Ticket = issueFaceTicket({
      sub: subject,
      jti: 'ticket-jti-l2-0000001',
      challenge: 'challenge-l2-0001',
      purpose: 'verify',
      dev: 'dev_outdoor_01',
      nonce: 'nonce-l2-000000000001',
      level: 'L2',
      irMode: 'required',
      iat: now,
      exp: now + 60,
    }, controlPrivate, 'test-ticket')

    const ticketClaims = verifyFaceTicket(l2Ticket, ticketPublic, { kid: 'test-ticket' })
    expect(ticketClaims.level).toBe('L2')
    expect(ticketClaims.irMode).toBe('required')

    const receipt = issueFaceResult({
      sub: subject,
      jti: 'ticket-jti-l2-0000001',
      challenge: 'challenge-l2-0001',
      purpose: 'verify',
      dev: 'dev_outdoor_01',
      nonce: 'nonce-l2-000000000001',
      outcome: 'match',
      liveness: true,
      level: 'L2',
      irMode: 'required',
      irLiveness: true,
      irSkipped: false,
      iat: now,
      exp: now + 60,
    }, facePrivate, 'test-result')

    const receiptClaims = verifyFaceResult(receipt, resultPublic, { kid: 'test-result' })
    expect(receiptClaims.level).toBe('L2')
    expect(receiptClaims.irMode).toBe('required')
    expect(receiptClaims.irLiveness).toBe(true)
    expect(receiptClaims.irSkipped).toBe(false)
  })

  it('treats legacy claims without level/irMode as L1/off', () => {
    const claims = verifyFaceTicket(ticket(), ticketPublic)
    expect(claims.level).toBeUndefined()
    expect(claims.irMode).toBeUndefined()
    expect(faceSecurityLevelOf(claims)).toBe('L1')
    expect(faceIrModeOf(claims)).toBe('off')
  })

  it('accepts IR failure flags at protocol layer (control plane enforces semantics)', () => {
    const now = nowSec()
    // 协议只校验类型；irMode=required 下 irLiveness=false / irSkipped=true 是否放行由控制面判定。
    const receipt = issueFaceResult({
      sub: subject,
      jti: 'ticket-jti-l2-0000002',
      challenge: 'challenge-l2-0002',
      purpose: 'verify',
      dev: 'dev_outdoor_01',
      nonce: 'nonce-l2-000000000002',
      outcome: 'match',
      liveness: true,
      level: 'L2',
      irMode: 'required',
      irLiveness: false,
      irSkipped: true,
      iat: now,
      exp: now + 60,
    }, facePrivate, 'test-result')

    const claims = verifyFaceResult(receipt, resultPublic, { kid: 'test-result' })
    expect(claims.irLiveness).toBe(false)
    expect(claims.irSkipped).toBe(true)
  })

  it('rejects invalid level/irMode values and non-boolean IR flags', () => {
    const now = nowSec()
    const base = {
      iss: 'enevts-control-plane',
      aud: 'enevts-face-service',
      sub: subject,
      jti: 'ticket-jti-0000000001',
      challenge: 'challenge-00000001',
      purpose: 'verify',
      dev: 'dev_front_01',
      nonce: 'nonce-0000000000000001',
      iat: now,
      exp: now + 60,
      v: 1,
    }

    const badLevel = signJws({ ...base, level: 'L3', irMode: 'required' }, controlPrivate)
    expect(() => verifyFaceTicket(badLevel, ticketPublic)).toThrow(/level/)

    const badIrMode = signJws({ ...base, level: 'L2', irMode: 'always' }, controlPrivate)
    expect(() => verifyFaceTicket(badIrMode, ticketPublic)).toThrow(/irMode/)

    const badIrLiveness = issueFaceResult({
      sub: subject,
      jti: 'ticket-jti-0000000001',
      challenge: 'challenge-00000001',
      purpose: 'verify',
      dev: 'dev_front_01',
      nonce: 'nonce-0000000000000001',
      outcome: 'match',
      liveness: true,
      level: 'L2',
      irMode: 'optional',
      irLiveness: 'yes' as unknown as boolean,
      iat: now,
      exp: now + 60,
    }, facePrivate)
    expect(() => verifyFaceResult(badIrLiveness, resultPublic)).toThrow(/irLiveness/)

    const badIrSkipped = issueFaceResult({
      sub: subject,
      jti: 'ticket-jti-0000000001',
      challenge: 'challenge-00000001',
      purpose: 'verify',
      dev: 'dev_front_01',
      nonce: 'nonce-0000000000000001',
      outcome: 'match',
      liveness: true,
      level: 'L2',
      irMode: 'optional',
      irSkipped: 1 as unknown as boolean,
      iat: now,
      exp: now + 60,
    }, facePrivate)
    expect(() => verifyFaceResult(badIrSkipped, resultPublic)).toThrow(/irSkipped/)
  })

  it('round-trips a group-scoped identify ticket and result', () => {
    const now = nowSec()
    const identifyTicket = issueFaceTicket({
      sub: FACE_NIL_SUBJECT,
      jti: 'ticket-jti-identify-01',
      challenge: 'challenge-identify-01',
      purpose: 'identify',
      dev: 'dev_front_01',
      group: 'floor-3',
      nonce: 'nonce-0000000000000002',
      iat: now,
      exp: now + 60,
    }, controlPrivate, 'test-ticket')

    const ticketClaims = verifyFaceTicket(identifyTicket, ticketPublic)
    expect(ticketClaims.purpose).toBe('identify')
    expect(ticketClaims.group).toBe('floor-3')

    const receipt = issueFaceResult({
      sub: FACE_NIL_SUBJECT,
      jti: 'ticket-jti-identify-01',
      challenge: 'challenge-identify-01',
      purpose: 'identify',
      dev: 'dev_front_01',
      group: 'floor-3',
      nonce: 'nonce-0000000000000002',
      outcome: 'identified',
      liveness: true,
      matches: [{ sub: subject }],
      model: 'mock',
      iat: now,
      exp: now + 60,
    }, facePrivate, 'test-result')

    const resultClaims = verifyFaceResult(receipt, resultPublic, { kid: 'test-result' })
    expect(resultClaims.outcome).toBe('identified')
    expect(resultClaims.matches?.[0]?.sub).toBe(subject)
  })

  it('rejects an identify ticket without a group', () => {
    const now = nowSec()
    const token = issueFaceTicket({
      sub: FACE_NIL_SUBJECT,
      jti: 'ticket-jti-identify-02',
      challenge: 'challenge-identify-02',
      purpose: 'identify',
      dev: 'dev_front_01',
      nonce: 'nonce-0000000000000003',
      iat: now,
      exp: now + 60,
    }, controlPrivate)

    expect(() => verifyFaceTicket(token, ticketPublic)).toThrow(/group/)
  })

  it('rejects a non-identify receipt that carries matches', () => {
    const now = nowSec()
    const receipt = issueFaceResult({
      sub: subject,
      jti: 'ticket-jti-0000000001',
      challenge: 'challenge-00000001',
      purpose: 'verify',
      dev: 'dev_front_01',
      nonce: 'nonce-0000000000000001',
      outcome: 'match',
      liveness: true,
      matches: [{ sub: subject }],
      iat: now,
      exp: now + 60,
    }, facePrivate)

    expect(() => verifyFaceResult(receipt, resultPublic)).toThrow(/matches/)
  })

  it('round-trips an admin request', () => {
    const admin = issueFaceAdminRequest({
      sub: subject,
      jti: 'admin-jti-0000000001',
      purpose: 'admin_delete',
      iat: nowSec(),
      exp: nowSec() + 60,
    }, controlPrivate, 'test-ticket')

    const claims = verifyFaceAdminRequest(admin, ticketPublic)
    expect(claims.purpose).toBe('admin_delete')
  })

  it('normalizes and hashes enrollment codes', () => {
    expect(normalizeEnrollCode('abcd-efgh')).toBe('ABCDEFGH')
    expect(hashEnrollCode('secret', 'ABCD-EFGH')).toBe(hashEnrollCode('secret', 'abcdefgh'))
    expect(hashEnrollCode('secret', 'ABCD-EFGH')).not.toBe(hashEnrollCode('other', 'ABCD-EFGH'))
  })

  it('generates human-friendly enrollment codes', () => {
    const code = generateEnrollCode()
    expect(code).toMatch(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/)
    expect(normalizeEnrollCode(code)).toHaveLength(8)
  })

  it('rejects alg confusion', () => {
    const now = nowSec()
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
    const payload = Buffer.from(JSON.stringify({
      iss: 'enevts-control-plane',
      aud: 'enevts-face-service',
      sub: subject,
      jti: 'ticket-jti-0000000001',
      challenge: 'challenge-00000001',
      purpose: 'verify',
      dev: 'dev_front_01',
      nonce: 'nonce-0000000000000001',
      iat: now,
      exp: now + 60,
    })).toString('base64url')

    expect(() => verifyFaceTicket(`${header}.${payload}.`, ticketPublic)).toThrow(/EdDSA|格式|段/)
  })

  it('accepts PEM keys as well as base64url DER', () => {
    const pem = generateKeyPairSync('ed25519')
    const privatePem = pem.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
    const publicPem = pem.publicKey.export({ format: 'pem', type: 'spki' }).toString()

    expect(loadFacePrivateKey(privatePem).asymmetricKeyType).toBe('ed25519')
    expect(loadFacePublicKey(publicPem).asymmetricKeyType).toBe('ed25519')
  })

  it('carries frame mode and burst thresholds on tickets', () => {
    const now = nowSec()
    const burstTicket = issueFaceTicket({
      sub: subject,
      jti: 'ticket-jti-burst-0001',
      challenge: 'challenge-burst-01',
      purpose: 'verify',
      dev: 'dev_outdoor_01',
      nonce: 'nonce-burst-00000000001',
      level: 'L1',
      irMode: 'off',
      frameMode: 'required',
      minFrames: 8,
      minConsistent: 5,
      iat: now,
      exp: now + 60,
    }, controlPrivate, 'test-ticket')

    const claims = verifyFaceTicket(burstTicket, ticketPublic, { kid: 'test-ticket' })
    expect(claims.frameMode).toBe('required')
    expect(claims.minFrames).toBe(8)
    expect(claims.minConsistent).toBe(5)
    expect(faceFrameModeOf(claims)).toBe('required')
    expect(faceMinFramesOf(claims)).toBe(8)
    expect(faceMinConsistentOf(claims)).toBe(5)
  })

  it('carries frame statistics and consensus on receipts', () => {
    const now = nowSec()
    const receipt = issueFaceResult({
      sub: subject,
      jti: 'ticket-jti-burst-0001',
      challenge: 'challenge-burst-01',
      purpose: 'verify',
      dev: 'dev_outdoor_01',
      nonce: 'nonce-burst-00000000001',
      outcome: 'match',
      liveness: true,
      level: 'L1',
      irMode: 'off',
      frameCount: 6,
      consistentFrames: 4,
      consensus: true,
      iat: now,
      exp: now + 60,
    }, facePrivate, 'test-result')

    const claims = verifyFaceResult(receipt, resultPublic, { kid: 'test-result' })
    expect(claims.frameCount).toBe(6)
    expect(claims.consistentFrames).toBe(4)
    expect(claims.consensus).toBe(true)
    expect(isFrameConsensusSatisfied({
      mode: 'required',
      minFrames: 6,
      minConsistent: 4,
      frameCount: claims.frameCount,
      consistentFrames: claims.consistentFrames,
      consensus: claims.consensus,
    })).toBe(true)
  })

  it('treats legacy claims without frame fields as single-frame/off', () => {
    const claims = verifyFaceTicket(ticket(), ticketPublic)
    expect(claims.frameMode).toBeUndefined()
    expect(claims.minFrames).toBeUndefined()
    expect(claims.minConsistent).toBeUndefined()
    expect(faceFrameModeOf(claims)).toBe('off')
    expect(faceMinFramesOf(claims)).toBe(FACE_DEFAULT_BURST_MIN_FRAMES)
    expect(faceMinConsistentOf(claims)).toBe(FACE_DEFAULT_BURST_MIN_CONSISTENT)

    const legacyReceipt = issueFaceResult({
      sub: subject,
      jti: 'ticket-jti-0000000001',
      challenge: 'challenge-00000001',
      purpose: 'verify',
      dev: 'dev_front_01',
      nonce: 'nonce-0000000000000001',
      outcome: 'match',
      liveness: true,
      iat: nowSec(),
      exp: nowSec() + 60,
    }, facePrivate, 'test-result')

    const receiptClaims = verifyFaceResult(legacyReceipt, resultPublic, { kid: 'test-result' })
    expect(receiptClaims.frameCount).toBeUndefined()
    expect(receiptClaims.consistentFrames).toBeUndefined()
    expect(receiptClaims.consensus).toBeUndefined()
    expect(isFrameConsensusSatisfied({
      mode: 'off',
      minFrames: FACE_DEFAULT_BURST_MIN_FRAMES,
      minConsistent: FACE_DEFAULT_BURST_MIN_CONSISTENT,
    })).toBe(true)
    expect(isFrameConsensusSatisfied({
      mode: 'optional',
      minFrames: FACE_DEFAULT_BURST_MIN_FRAMES,
      minConsistent: FACE_DEFAULT_BURST_MIN_CONSISTENT,
    })).toBe(true)
    expect(isFrameConsensusSatisfied({
      mode: 'required',
      minFrames: FACE_DEFAULT_BURST_MIN_FRAMES,
      minConsistent: FACE_DEFAULT_BURST_MIN_CONSISTENT,
    })).toBe(false)
  })

  it('rejects invalid frame claims', () => {
    const badFrameMode = ticket({ frameMode: 'always' as unknown as 'required' })
    expect(() => verifyFaceTicket(badFrameMode, ticketPublic)).toThrow(/frameMode/)

    const badMinFrames = ticket({ frameMode: 'required', minFrames: 1 })
    expect(() => verifyFaceTicket(badMinFrames, ticketPublic)).toThrow(/minFrames/)

    const badMinConsistent = ticket({ frameMode: 'required', minFrames: 6, minConsistent: 7 })
    expect(() => verifyFaceTicket(badMinConsistent, ticketPublic)).toThrow(/minConsistent/)

    const now = nowSec()
    const baseReceipt = {
      sub: subject,
      jti: 'ticket-jti-0000000001',
      challenge: 'challenge-00000001',
      purpose: 'verify' as const,
      dev: 'dev_front_01',
      nonce: 'nonce-0000000000000001',
      outcome: 'match' as const,
      liveness: true,
      iat: now,
      exp: now + 60,
    }

    const badFrameCount = issueFaceResult({ ...baseReceipt, frameCount: -1 }, facePrivate)
    expect(() => verifyFaceResult(badFrameCount, resultPublic)).toThrow(/frameCount/)

    const badConsistentFrames = issueFaceResult(
      { ...baseReceipt, frameCount: 3, consistentFrames: 4 },
      facePrivate,
    )
    expect(() => verifyFaceResult(badConsistentFrames, resultPublic)).toThrow(/consistentFrames/)

    const badConsensus = issueFaceResult(
      { ...baseReceipt, consensus: 'yes' as unknown as boolean },
      facePrivate,
    )
    expect(() => verifyFaceResult(badConsensus, resultPublic)).toThrow(/consensus/)
  })

  it('evaluates frame consensus by mode', () => {
    const required = { mode: 'required' as const, minFrames: 6, minConsistent: 4 }

    expect(isFrameConsensusSatisfied({
      ...required, frameCount: 6, consistentFrames: 4, consensus: true,
    })).toBe(true)
    expect(isFrameConsensusSatisfied({
      ...required, frameCount: 5, consistentFrames: 4, consensus: true,
    })).toBe(false)
    expect(isFrameConsensusSatisfied({
      ...required, frameCount: 6, consistentFrames: 3, consensus: true,
    })).toBe(false)
    expect(isFrameConsensusSatisfied({
      ...required, frameCount: 6, consistentFrames: 4, consensus: false,
    })).toBe(false)

    // optional：单帧旧终端直接放行，多帧必须带共识
    expect(isFrameConsensusSatisfied({
      mode: 'optional', minFrames: 6, minConsistent: 4, frameCount: 1,
    })).toBe(true)
    expect(isFrameConsensusSatisfied({
      mode: 'optional', minFrames: 6, minConsistent: 4, frameCount: 2,
    })).toBe(false)
    expect(isFrameConsensusSatisfied({
      mode: 'optional', minFrames: 6, minConsistent: 4, frameCount: 2, consensus: true,
    })).toBe(true)

    // off：完全忽略帧字段
    expect(isFrameConsensusSatisfied({
      mode: 'off', minFrames: 6, minConsistent: 4, frameCount: 0, consensus: false,
    })).toBe(true)
  })
})
