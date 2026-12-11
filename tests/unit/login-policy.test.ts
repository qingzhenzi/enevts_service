import { describe, expect, it } from 'vitest'
import {
  CAPTCHA_ACCOUNT_THRESHOLD,
  CAPTCHA_IP_THRESHOLD,
  LOCK_MAX_MINUTES,
  lockMinutesFor,
  lockRemainingSec,
  needsCaptcha,
} from '../../server/utils/login-policy'
import { createCaptcha, verifyCaptcha } from '../../server/utils/captcha'

describe('lockMinutesFor', () => {
  it('does not lock below the threshold', () => {
    expect(lockMinutesFor(0)).toBe(0)
    expect(lockMinutesFor(4)).toBe(0)
  })

  it('backs off exponentially from 1 minute', () => {
    expect(lockMinutesFor(5)).toBe(1)
    expect(lockMinutesFor(6)).toBe(2)
    expect(lockMinutesFor(7)).toBe(4)
    expect(lockMinutesFor(8)).toBe(8)
  })

  it('caps at 15 minutes', () => {
    expect(lockMinutesFor(9)).toBe(LOCK_MAX_MINUTES)
    expect(lockMinutesFor(50)).toBe(LOCK_MAX_MINUTES)
  })

  it('ignores invalid input', () => {
    expect(lockMinutesFor(Number.NaN)).toBe(0)
  })
})

describe('needsCaptcha', () => {
  it('is off for occasional mistakes', () => {
    expect(needsCaptcha(0, 0)).toBe(false)
    expect(needsCaptcha(2, 9)).toBe(false)
  })

  it('turns on at the account threshold', () => {
    expect(needsCaptcha(CAPTCHA_ACCOUNT_THRESHOLD, 0)).toBe(true)
  })

  it('turns on at the ip threshold', () => {
    expect(needsCaptcha(0, CAPTCHA_IP_THRESHOLD)).toBe(true)
  })
})

describe('lockRemainingSec', () => {
  it('returns 0 without a lock', () => {
    expect(lockRemainingSec(null)).toBe(0)
    expect(lockRemainingSec(undefined)).toBe(0)
  })

  it('rounds up remaining time', () => {
    const now = 1_000_000
    expect(lockRemainingSec(new Date(now + 30_000), now)).toBe(30)
    expect(lockRemainingSec(new Date(now + 1_500), now)).toBe(2)
  })

  it('returns 0 for expired locks', () => {
    expect(lockRemainingSec(new Date(1_000_000 - 1), 1_000_000)).toBe(0)
  })

  it('accepts numeric timestamps', () => {
    expect(lockRemainingSec(1_060_000, 1_000_000)).toBe(60)
  })
})

describe('captcha store', () => {
  it('creates an svg data url', () => {
    const captcha = createCaptcha()
    expect(captcha.id).toBeTruthy()
    expect(captcha.svg.startsWith('data:image/svg+xml;base64,')).toBe(true)
    expect(captcha.expiresInSec).toBeGreaterThan(0)
  })

  it('rejects empty or unknown captcha ids', () => {
    expect(verifyCaptcha('', 'abcd')).toBe(false)
    expect(verifyCaptcha('missing-id', 'abcd')).toBe(false)
    const captcha = createCaptcha()
    expect(verifyCaptcha(captcha.id, '')).toBe(false)
  })
})
