import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isTrafficExcludedPath, normalizeTrafficPath, round2 } from '../../server/utils/stats'
import { summarizeResourceSamples, type ResourceSamplePoint } from '../../face-service/src/resources'
import { FaceStore } from '../../face-service/src/db'

describe('traffic self-poll exclusions', () => {
  it('excludes overview and attendance sheet polling paths from traffic buckets', () => {
    expect(isTrafficExcludedPath('/api/admin/overview/analytics')).toBe(true)
    expect(isTrafficExcludedPath('/api/admin/events/attendance-sheet?date=2026-12-24')).toBe(true)
    expect(isTrafficExcludedPath('/api/admin/events')).toBe(true)
    expect(isTrafficExcludedPath('/api/admin/events/attendance-sheet/1')).toBe(false)
    expect(isTrafficExcludedPath('/admin/attendance')).toBe(false)
  })
})

describe('normalizeTrafficPath', () => {
  it('replaces numeric id segments', () => {
    expect(normalizeTrafficPath('/admin/events/123')).toBe('/admin/events/:id')
    expect(normalizeTrafficPath('/api/admin/users/42/roles')).toBe('/api/admin/users/:id/roles')
    expect(normalizeTrafficPath('/api/devices/7')).toBe('/api/devices/:id')
  })

  it('strips query string', () => {
    expect(normalizeTrafficPath('/admin/events?q=abc')).toBe('/admin/events')
  })

  it('normalizes uuid / long-hex / prefixed business id segments', () => {
    expect(normalizeTrafficPath('/api/devices/dev_abc123/status')).toBe('/api/devices/:id/status')
    expect(normalizeTrafficPath('/api/persons/u_0123abcdef')).toBe('/api/persons/:id')
    expect(normalizeTrafficPath('/api/x/9f8e7d6c5b4a3210')).toBe('/api/x/:id')
    expect(normalizeTrafficPath('/api/x/123e4567-e89b-12d3-a456-426614174000')).toBe('/api/x/:id')
  })

  it('keeps root and non-numeric segments untouched', () => {
    expect(normalizeTrafficPath('/')).toBe('/')
    expect(normalizeTrafficPath('/admin/2026-report')).toBe('/admin/2026-report')
  })
})

describe('round2', () => {
  it('rounds to two decimals', () => {
    expect(round2(1.234)).toBe(1.23)
    expect(round2(1.235)).toBe(1.24)
    expect(round2(0)).toBe(0)
  })
})

describe('summarizeResourceSamples', () => {
  const now = 1_700_000_000_000

  function point(secAgo: number, selfCpu: number, engineCpu: number | null, rss = 100, engineRss = 50): ResourceSamplePoint {
    return {
      at: now - secAgo * 1000,
      self: { cpuPercent: selfCpu, rssBytes: rss },
      engine: engineCpu === null ? null : { cpuPercent: engineCpu, rssBytes: engineRss },
    }
  }

  it('averages and peaks within the 30s window', () => {
    const summary = summarizeResourceSamples([
      point(40, 99, 99), // 窗口外，应被排除
      point(2, 2, 1, 100),
      point(1, 6, 3, 200),
      point(0, 4, 2, 150),
    ], 30, now)

    expect(summary).not.toBeNull()
    expect(summary!.samples).toBe(3)
    expect(summary!.cpuPercent).toBe(4) // (2+6+4)/3
    expect(summary!.cpuMaxPercent).toBe(6)
    expect(summary!.engine?.cpuPercent).toBe(2)
    expect(summary!.engine?.cpuMaxPercent).toBe(3)
    expect(summary!.totalCpuPercent).toBe(6)
    expect(summary!.totalCpuMaxPercent).toBe(9) // 同一秒 self+engine 的最大值
    expect(summary!.rssBytes).toBe(150) // 最近样本
    expect(summary!.rssMaxBytes).toBe(200)
    expect(summary!.totalMemBytes).toBe(200) // 150 + 50
  })

  it('returns null when no samples fall in the window', () => {
    expect(summarizeResourceSamples([point(60, 5, 5)], 30, now)).toBeNull()
    expect(summarizeResourceSamples([], 30, now)).toBeNull()
  })

  it('handles missing engine samples', () => {
    const summary = summarizeResourceSamples([
      point(1, 3, null),
      point(0, 5, null, 300),
    ], 30, now)
    expect(summary!.engine).toBeNull()
    expect(summary!.cpuPercent).toBe(4)
    expect(summary!.totalCpuMaxPercent).toBe(5)
    expect(summary!.totalMemBytes).toBe(300)
  })
})

describe('FaceStore.verifyStats', () => {
  let dir: string
  let store: FaceStore

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'enevts-stats-'))
    store = new FaceStore(join(dir, 'face.db'))
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('classifies success / failure / duplicates per action, reason and device', () => {
    store.audit({ action: 'verify', outcome: 'match', deviceRef: 'dev_a' })
    store.audit({ action: 'verify', outcome: 'no_match', deviceRef: 'dev_a' })
    store.audit({ action: 'verify', outcome: 'receipt_replayed', deviceRef: 'dev_b' })
    store.audit({ action: 'identify', outcome: 'identified', deviceRef: 'dev_a' })
    store.audit({ action: 'identify', outcome: 'error', deviceRef: 'dev_b', meta: { reason: 'quality_failed' } })
    store.audit({ action: 'enroll', outcome: 'match', deviceRef: 'dev_a' }) // 非验证动作不计入

    const stats = store.verifyStats(0)
    expect(stats.actions.verify).toEqual({ success: 1, failure: 1, duplicates: 1, total: 3 })
    expect(stats.actions.identify).toEqual({ success: 1, failure: 1, duplicates: 0, total: 2 })

    expect(stats.byReason).toContainEqual({ action: 'verify', reason: 'no_match', count: 1 })
    expect(stats.byReason).toContainEqual({ action: 'identify', reason: 'quality_failed', count: 1 })

    const devAVerify = stats.byDevice.find(d => d.deviceRef === 'dev_a' && d.action === 'verify')
    expect(devAVerify).toEqual({ deviceRef: 'dev_a', action: 'verify', success: 1, failure: 1, duplicates: 0 })
    const devBDuplicate = stats.byDevice.find(d => d.deviceRef === 'dev_b' && d.action === 'verify')
    expect(devBDuplicate?.duplicates).toBe(1)
  })

  it('respects the since boundary', () => {
    store.audit({ action: 'verify', outcome: 'match' })
    const future = Math.floor(Date.now() / 1000) + 3600
    expect(store.verifyStats(future).actions.verify.total).toBe(0)
    expect(store.verifyStats(0).actions.verify.total).toBe(1)
  })
})
