import { afterEach, describe, expect, it } from 'vitest'
import { defaultAppSettings, isEmailDomainAllowed } from '../../server/utils/settings'
import {
  DEFAULT_TERMINAL_BRAND,
  formatTerminalBrand,
  normalizeTerminalBrandExtra,
} from '../../shared/terminal'

const envBackup = { ...process.env }

afterEach(() => {
  for (const key of [
    'ALLOWED_EMAIL_DOMAINS',
    'AUTH_AUTO_PROVISION',
    'DEVICE_EVENT_MAX_FUTURE_SEC',
    'DEVICE_EVENT_MAX_AGE_DAYS',
    'FACE_IDENTIFY_ENABLED',
    'FACE_IDENTIFY_GROUPS',
    'ATTENDANCE_EXIT_ENABLED',
    'TERMINAL_BRAND',
  ]) {
    if (envBackup[key] === undefined) delete process.env[key]
    else process.env[key] = envBackup[key]
  }
})

describe('email domain allowlist', () => {
  it('allows everything when the list is empty', () => {
    expect(isEmailDomainAllowed('a@anywhere.com', [])).toBe(true)
  })

  it('allows exact domains and subdomains', () => {
    expect(isEmailDomainAllowed('a@example.com', ['example.com'])).toBe(true)
    expect(isEmailDomainAllowed('a@sub.example.com', ['example.com'])).toBe(true)
  })

  it('rejects other domains and malformed emails', () => {
    expect(isEmailDomainAllowed('a@evil.com', ['example.com'])).toBe(false)
    expect(isEmailDomainAllowed('a@notexample.com', ['example.com'])).toBe(false)
    expect(isEmailDomainAllowed('no-at-sign', ['example.com'])).toBe(false)
  })
})

describe('default settings', () => {
  it('reads registration/time defaults from env', () => {
    process.env.ALLOWED_EMAIL_DOMAINS = 'Example.com, subsidiary.example.com'
    process.env.AUTH_AUTO_PROVISION = 'false'
    process.env.DEVICE_EVENT_MAX_FUTURE_SEC = '120'
    process.env.DEVICE_EVENT_MAX_AGE_DAYS = '7'
    process.env.TERMINAL_BRAND = '示例学校'

    const settings = defaultAppSettings()
    expect(settings.allowedEmailDomains).toEqual(['example.com', 'subsidiary.example.com'])
    expect(settings.autoProvision).toBe(false)
    expect(settings.eventMaxFutureSec).toBe(120)
    expect(settings.eventMaxAgeDays).toBe(7)
    expect(settings.terminalBrand).toBe('示例学校')
  })

  it('falls back to safe defaults', () => {
    delete process.env.ALLOWED_EMAIL_DOMAINS
    delete process.env.AUTH_AUTO_PROVISION
    delete process.env.DEVICE_EVENT_MAX_FUTURE_SEC
    delete process.env.DEVICE_EVENT_MAX_AGE_DAYS
    delete process.env.TERMINAL_BRAND

    const settings = defaultAppSettings()
    expect(settings.allowedEmailDomains).toEqual([])
    expect(settings.autoProvision).toBe(true)
    expect(settings.eventMaxFutureSec).toBe(300)
    expect(settings.eventMaxAgeDays).toBe(30)
    expect(settings.terminalBrand).toBe('')
  })

  it('reads 1:N defaults from env and drops malformed groups', () => {
    process.env.FACE_IDENTIFY_ENABLED = 'true'
    process.env.FACE_IDENTIFY_GROUPS = 'floor-3, floor-4 , bad group, floor-3'

    const settings = defaultAppSettings()
    expect(settings.faceIdentifyEnabled).toBe(true)
    expect(settings.faceIdentifyGroups).toEqual(['floor-3', 'floor-4'])
  })

  it('defaults 1:N to off with an empty whitelist', () => {
    delete process.env.FACE_IDENTIFY_ENABLED
    delete process.env.FACE_IDENTIFY_GROUPS

    const settings = defaultAppSettings()
    expect(settings.faceIdentifyEnabled).toBe(false)
    expect(settings.faceIdentifyGroups).toEqual([])
  })

  it('defaults attendance exit support on unless env disables it', () => {
    delete process.env.ATTENDANCE_EXIT_ENABLED
    expect(defaultAppSettings().attendanceExitEnabled).toBe(true)

    process.env.ATTENDANCE_EXIT_ENABLED = 'false'
    expect(defaultAppSettings().attendanceExitEnabled).toBe(false)
  })
})

describe('terminal brand', () => {
  it('always keeps the Powered by QEStudio prefix', () => {
    expect(formatTerminalBrand('')).toBe(DEFAULT_TERMINAL_BRAND)
    expect(formatTerminalBrand('示例学校')).toBe('Powered by QEStudio × 示例学校')
    expect(formatTerminalBrand('× 示例学校')).toBe('Powered by QEStudio × 示例学校')
  })

  it('does not duplicate an existing full brand string', () => {
    expect(formatTerminalBrand('Powered by QEStudio × 示例学校'))
      .toBe('Powered by QEStudio × 示例学校')
    expect(formatTerminalBrand('Powered by QEStudio')).toBe('Powered by QEStudio')
  })

  it('stores only the extra content in admin settings', () => {
    expect(normalizeTerminalBrandExtra('Powered by QEStudio')).toBe('')
    expect(normalizeTerminalBrandExtra('Powered by QEStudio × 示例学校')).toBe('示例学校')
    expect(normalizeTerminalBrandExtra('示例学校')).toBe('示例学校')
  })
})
