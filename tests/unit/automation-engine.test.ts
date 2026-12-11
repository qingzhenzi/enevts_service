import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { AutomationActionType, AutomationTrigger } from '../../shared/automation'
import { encryptDeviceSecret } from '../../server/utils/crypto'

// engine 依赖 db 模块（模块加载时读取 DATABASE_URL）；这里用内存 SQLite，
// 并按 server/db/migrations 建真实表，既能测纯函数，也能测去重/冷却/最近开锁短路。
process.env.DATABASE_URL = ':memory:'
process.env.DB_DIALECT = 'sqlite'
process.env.NUXT_APP_SECRET = 'unit-test-secret-unit-test-secret'
process.env.LOG_TO_FILE = 'false'

type EngineModule = typeof import('../../server/utils/automation/engine')
type DbModule = typeof import('../../server/utils/db')

let engine: EngineModule
let dbModule: DbModule
/** better-sqlite3 原生连接，直接跑 SQL 便于断言落库结果 */
let db: any

let siteId = 0
let personId = 0
let terminalId = 0
let doorId = 0
let lampId = 0

interface RuleSpec {
  trigger?: AutomationTrigger
  actions?: Array<{ type: AutomationActionType, deviceId: number, params?: Record<string, unknown> }>
  cooldownMs?: number
  maxRunsPerDay?: number | null
  priority?: number
  conditions?: unknown[]
}

function insertDevice(publicId: string, kind: string, transport: string, capabilities: string[]) {
  const now = Math.floor(Date.now() / 1000)
  const result = db.prepare(`
    insert into devices
      (public_id, name, status, kind, transport, capabilities, hmac_secret_enc, heartbeat_interval_sec, site_id, created_at, updated_at)
    values (?, ?, 'active', ?, ?, ?, ?, 60, ?, ?, ?)
  `).run(
    publicId,
    `单元-${publicId}`,
    kind,
    transport,
    JSON.stringify(capabilities),
    encryptDeviceSecret(`evt_hmac_${randomBytes(16).toString('base64url')}`),
    siteId,
    now,
    now,
  )
  return Number(result.lastInsertRowid)
}

function insertRule(spec: RuleSpec = {}): number {
  const now = Math.floor(Date.now() / 1000)
  const trigger = spec.trigger ?? {
    type: 'face.verified',
    params: { terminalDeviceId: terminalId },
  }
  const actions = spec.actions ?? [{ type: 'lamp.on' as AutomationActionType, deviceId: lampId }]

  const inserted = db.prepare(`
    insert into automation_rules
      (site_id, name, enabled, priority, trigger, conditions, cooldown_ms, max_runs_per_day, stop_on_error, version, created_by, updated_by, created_at, updated_at)
    values (?, ?, 1, ?, ?, ?, ?, ?, 0, 1, null, null, ?, ?)
  `).run(
    siteId,
    `单元规则-${randomBytes(4).toString('hex')}`,
    spec.priority ?? 100,
    JSON.stringify(trigger),
    JSON.stringify(spec.conditions ?? []),
    spec.cooldownMs ?? 0,
    spec.maxRunsPerDay ?? null,
    now,
    now,
  )
  const ruleId = Number(inserted.lastInsertRowid)

  actions.forEach((action, index) => {
    db.prepare(`
      insert into automation_rule_actions (rule_id, seq, device_id, type, params, delay_ms, timeout_ms, retries)
      values (?, ?, ?, ?, ?, 0, 3000, 1)
    `).run(ruleId, index + 1, action.deviceId, action.type, JSON.stringify(action.params ?? {}))
  })

  return ruleId
}

function countRuns(ruleId: number): number {
  const row = db.prepare('select count(*) as count from automation_runs where rule_id = ?').get(ruleId)
  return Number(row.count)
}

function trigger(input: Partial<Parameters<EngineModule['triggerAutomation']>[0]> = {}) {
  return engine.triggerAutomation({
    type: 'face.verified',
    sourceDeviceId: terminalId,
    personId,
    ...input,
  })
}

beforeAll(async () => {
  dbModule = await import('../../server/utils/db')
  const { migrate } = await import('drizzle-orm/better-sqlite3/migrator')
  migrate(dbModule.db, {
    migrationsFolder: resolve(process.cwd(), 'server/db/migrations/sqlite'),
  })
  db = dbModule.dbClient

  const now = Math.floor(Date.now() / 1000)
  siteId = Number(db.prepare(`
    insert into sites (key, name, timezone, created_at) values (?, ?, 'Asia/Shanghai', ?)
  `).run('unit-automation-site', '单元测试站点', now).lastInsertRowid)

  personId = Number(db.prepare(`
    insert into persons (code, uid, name, department, status, meta, created_at, updated_at)
    values (?, ?, ?, '研发部', 'active', '{}', ?, ?)
  `).run('per_unit_auto_1', 'UNIT-AUTO-1', '单元测试人员', now, now).lastInsertRowid)

  terminalId = insertDevice('dev_unit_terminal', 'terminal', 'http', ['face.verify'])
  doorId = insertDevice('dev_unit_door', 'door', 'ws', ['door.unlock', 'door.hold', 'door.state'])
  lampId = insertDevice('dev_unit_lamp', 'lamp', 'ws', ['lamp.on', 'lamp.off', 'lamp.set'])

  engine = await import('../../server/utils/automation/engine')
})

beforeEach(() => {
  // 每个用例从空规则/运行记录开始，避免规则互相命中
  db.exec(`
    delete from device_commands;
    delete from automation_run_actions;
    delete from automation_runs;
    delete from automation_rule_actions;
    delete from automation_rules;
  `)
  // 传一个更晚的时间，把“最近开锁”内存缓存全部清掉
  engine.pruneRecentUnlocks(Date.now() + 120_000)
})

afterAll(() => {
  db?.close?.()
})

describe('normalizeActionParams 参数夹紧', () => {
  it('door.unlock 时长限制在 300–10000ms', () => {
    expect(engine.normalizeActionParams('door.unlock', { durationMs: 1 }).durationMs).toBe(300)
    expect(engine.normalizeActionParams('door.unlock', { durationMs: 999_999 }).durationMs).toBe(10_000)
    expect(engine.normalizeActionParams('door.unlock', {}).durationMs).toBe(3_000)
  })

  it('door.hold 允许到 1 小时', () => {
    expect(engine.normalizeActionParams('door.hold', { durationMs: 600_000 }).durationMs).toBe(600_000)
    expect(engine.normalizeActionParams('door.hold', { durationMs: 9_999_999 }).durationMs).toBe(3_600_000)
  })

  it('lamp.set 亮度 0–100，speaker.tts 文本截断 200 字', () => {
    expect(engine.normalizeActionParams('lamp.set', { on: true, brightness: 250 }).brightness).toBe(100)
    expect(engine.normalizeActionParams('lamp.set', { brightness: -5 }).brightness).toBe(0)
    const tts = engine.normalizeActionParams('speaker.tts', { text: 'x'.repeat(500), volume: 100 })
    expect(String(tts.text)).toHaveLength(200)
    expect(tts.volume).toBe(100)
  })

  it('lamp.on/off/toggle 不带额外参数', () => {
    expect(engine.normalizeActionParams('lamp.on', { on: true })).toEqual({})
    expect(engine.normalizeActionParams('lamp.toggle', {})).toEqual({})
  })
})

describe('clampDoorDuration 门锁脉冲硬上限', () => {
  it('unlock 永不产生 >10s 的脉冲', () => {
    expect(engine.clampDoorDuration('door.unlock', { durationMs: 60_000 })).toBe(10_000)
    expect(engine.clampDoorDuration('door.unlock', { durationMs: 3_000 })).toBe(3_000)
  })

  it('hold 允许最长 1 小时', () => {
    expect(engine.clampDoorDuration('door.hold', { durationMs: 3_600_000 })).toBe(3_600_000)
    expect(engine.clampDoorDuration('door.hold', { durationMs: 3_600_001 })).toBe(3_600_000)
  })
})

describe('buildDedupeKey', () => {
  it('有 triggerRef 时稳定：rule:{id}:event:{ref}', () => {
    expect(engine.buildDedupeKey(12, 'challenge_abc')).toBe('rule:12:event:challenge_abc')
    expect(engine.buildDedupeKey(12, 'challenge_abc')).toBe(engine.buildDedupeKey(12, 'challenge_abc'))
  })

  it('无 triggerRef 时每次唯一（不做事件级去重）', () => {
    const a = engine.buildDedupeKey(12, null)
    const b = engine.buildDedupeKey(12, undefined)
    expect(a).toMatch(/^rule:12:event:/)
    expect(a).not.toBe(b)
  })
})

describe('isCooldownBlocked', () => {
  const now = new Date('2026-12-10T10:00:00.000Z')

  it('冷却窗口内拦截', () => {
    expect(engine.isCooldownBlocked(5_000, new Date(now.getTime() - 1_000), now)).toBe(true)
  })

  it('超过冷却窗口放行', () => {
    expect(engine.isCooldownBlocked(5_000, new Date(now.getTime() - 6_000), now)).toBe(false)
  })

  it('cooldownMs=0 / 从未执行过不拦截', () => {
    expect(engine.isCooldownBlocked(0, new Date(now.getTime() - 1), now)).toBe(false)
    expect(engine.isCooldownBlocked(5_000, null, now)).toBe(false)
  })
})

describe('isDailyQuotaExceeded', () => {
  it('达到上限即拦截', () => {
    expect(engine.isDailyQuotaExceeded(10, 10)).toBe(true)
    expect(engine.isDailyQuotaExceeded(10, 11)).toBe(true)
    expect(engine.isDailyQuotaExceeded(10, 9)).toBe(false)
  })

  it('null / 0 表示不限', () => {
    expect(engine.isDailyQuotaExceeded(null, 9_999)).toBe(false)
    expect(engine.isDailyQuotaExceeded(0, 9_999)).toBe(false)
  })
})

describe('computeRunStatus', () => {
  it('全部 acked → succeeded', () => {
    expect(engine.computeRunStatus(['acked', 'acked'])).toBe('succeeded')
    expect(engine.computeRunStatus([])).toBe('succeeded')
  })

  it('成功 + 失败/超时 → partial', () => {
    expect(engine.computeRunStatus(['acked', 'failed'])).toBe('partial')
    expect(engine.computeRunStatus(['acked', 'timed_out'])).toBe('partial')
  })

  it('全部失败 → failed；门锁超时单独存在 → partial', () => {
    expect(engine.computeRunStatus(['failed', 'failed'])).toBe('failed')
    expect(engine.computeRunStatus(['expired'])).toBe('failed')
    expect(engine.computeRunStatus(['timed_out'])).toBe('partial')
  })

  it('还有未完成动作 → running', () => {
    expect(engine.computeRunStatus(['pending', 'acked'])).toBe('running')
    expect(engine.computeRunStatus(['sent'])).toBe('running')
  })
})

describe('startOfZonedDay', () => {
  it('按站点时区切分自然日（Asia/Shanghai）', () => {
    const start = engine.startOfZonedDay(new Date('2026-12-10T02:00:00.000Z'), 'Asia/Shanghai')
    expect(start.toISOString()).toBe('2026-12-09T16:00:00.000Z')
  })

  it('本地午夜边界前后切到不同的自然日', () => {
    // 2026-12-10 23:59 +08 == 2026-12-10T15:59Z
    expect(engine.startOfZonedDay(new Date('2026-12-10T15:59:00.000Z'), 'Asia/Shanghai').toISOString())
      .toBe('2026-12-09T16:00:00.000Z')
    // 2026-12-11 00:00 +08 == 2026-12-10T16:00Z
    expect(engine.startOfZonedDay(new Date('2026-12-10T16:00:00.000Z'), 'Asia/Shanghai').toISOString())
      .toBe('2026-12-10T16:00:00.000Z')
  })

  it('非法时区回退 UTC 不抛异常', () => {
    const start = engine.startOfZonedDay(new Date('2026-12-10T02:00:00.000Z'), 'Not/AZone')
    expect(start).toBeInstanceOf(Date)
  })
})

describe('getUnlockAckTimeoutMs', () => {
  it('默认 2500ms，并在 1500–5000 内夹紧', () => {
    const previous = process.env.AUTOMATION_UNLOCK_ACK_TIMEOUT_MS
    try {
      delete process.env.AUTOMATION_UNLOCK_ACK_TIMEOUT_MS
      expect(engine.getUnlockAckTimeoutMs()).toBe(2_500)

      process.env.AUTOMATION_UNLOCK_ACK_TIMEOUT_MS = '100'
      expect(engine.getUnlockAckTimeoutMs()).toBe(1_500)

      process.env.AUTOMATION_UNLOCK_ACK_TIMEOUT_MS = '99999'
      expect(engine.getUnlockAckTimeoutMs()).toBe(5_000)
    } finally {
      if (previous === undefined) delete process.env.AUTOMATION_UNLOCK_ACK_TIMEOUT_MS
      else process.env.AUTOMATION_UNLOCK_ACK_TIMEOUT_MS = previous
    }
  })
})

// ---------------------------------------------------------------------------
// 内存 SQLite 集成：去重、冷却、日上限、时长夹紧、最近开锁短路、负向触发防御
// ---------------------------------------------------------------------------

describe('triggerAutomation（内存 SQLite）', () => {
  it('同一 triggerRef 只建一条 run，dedupeKey 稳定且第二次标记 deduped', async () => {
    const ruleId = insertRule({ actions: [{ type: 'lamp.on', deviceId: lampId }] })

    const first = await trigger({ triggerRef: 'challenge_dedupe_1' })
    expect(first.matched).toBe(true)
    expect(first.deduped).toBe(false)
    expect(first.runs).toHaveLength(1)

    const second = await trigger({ triggerRef: 'challenge_dedupe_1' })
    expect(second.deduped).toBe(true)
    expect(second.runs[0]?.runId).toBe(first.runs[0]?.runId)
    expect(countRuns(ruleId)).toBe(1)

    const row = db.prepare('select dedupe_key from automation_runs where rule_id = ?').get(ruleId)
    expect(row.dedupe_key).toBe(`rule:${ruleId}:event:challenge_dedupe_1`)
  })

  it('冷却期内第二条只记 skipped(cooldown)，不执行动作', async () => {
    const ruleId = insertRule({
      cooldownMs: 60_000,
      actions: [{ type: 'lamp.on', deviceId: lampId }],
    })

    const first = await trigger({ triggerRef: 'challenge_cool_1' })
    expect(first.runs[0]?.status).not.toBe('skipped')

    const second = await trigger({ triggerRef: 'challenge_cool_2' })
    expect(second.runs[0]?.status).toBe('skipped')
    expect(second.runs[0]?.reason).toBe('cooldown')
    expect(countRuns(ruleId)).toBe(2)

    const rows = db.prepare('select status, reason from automation_runs where rule_id = ? order by id').all(ruleId)
    expect(rows[1]).toMatchObject({ status: 'skipped', reason: 'cooldown' })
  })

  it('每日上限达到后只记 skipped(quota)', async () => {
    insertRule({
      maxRunsPerDay: 1,
      actions: [{ type: 'lamp.on', deviceId: lampId }],
    })

    const first = await trigger({ triggerRef: 'challenge_quota_1' })
    expect(first.runs[0]?.status).not.toBe('skipped')

    const second = await trigger({ triggerRef: 'challenge_quota_2' })
    expect(second.runs[0]?.status).toBe('skipped')
    expect(second.runs[0]?.reason).toBe('quota')
  })

  it('门锁动作运行时再次夹紧 durationMs，超长配置落库也是 10s', async () => {
    const ruleId = insertRule({
      actions: [{ type: 'door.unlock', deviceId: doorId, params: { durationMs: 999_999 } }],
    })

    const result = await trigger({ triggerRef: 'challenge_duration_1' })
    expect(result.unlock).not.toBeNull()
    expect(result.unlock?.durationMs).toBe(10_000)

    const action = db.prepare('select params from automation_run_actions where run_id = (select id from automation_runs where rule_id = ?)').get(ruleId)
    expect(JSON.parse(action.params).durationMs).toBe(10_000)
  })

  it('最近开锁短路：同人同门 5s 内复用 actionId，不建新 run', async () => {
    const ruleId = insertRule({
      actions: [{ type: 'door.unlock', deviceId: doorId, params: { durationMs: 3000 } }],
    })

    const first = await trigger({ triggerRef: 'challenge_short_1' })
    expect(first.unlock?.status).toBe('unavailable')
    expect(first.unlock?.reason).toBe('unlock_offline')

    const second = await trigger({ triggerRef: 'challenge_short_2' })
    expect(second.unlock?.actionId).toBe(first.unlock?.actionId)
    expect(second.runs[0]?.reason).toBe('recent_unlock')
    expect(second.runs[0]?.status).toBe('skipped')
    expect(countRuns(ruleId)).toBe(1)

    // 缓存可以被插件定时清理
    expect(engine.pruneRecentUnlocks(Date.now() + 120_000)).toBeGreaterThanOrEqual(1)
    expect(engine.pruneRecentUnlocks()).toBe(0)
  })

  it('门锁离线时 run/action/command 如实记录，绝不返回 unlocked', async () => {
    const ruleId = insertRule({
      actions: [{ type: 'door.unlock', deviceId: doorId }],
    })

    const result = await trigger({ triggerRef: 'challenge_offline_1' })
    expect(result.unlock?.status).toBe('unavailable')

    const run = db.prepare('select status, reason from automation_runs where rule_id = ?').get(ruleId)
    expect(run.status).toBe('failed')
    expect(run.reason).toBe('unlock_offline')

    const action = db.prepare('select status, error from automation_run_actions where run_id = (select id from automation_runs where rule_id = ?)').get(ruleId)
    expect(action.status).toBe('failed')
    expect(action.error).toBe('unavailable')

    const command = db.prepare('select status, error from device_commands where action_id = ?').get(result.unlock?.actionId)
    expect(command.status).toBe('failed')
    expect(command.error).toBe('unlock_offline')
  })

  it('负向触发即使绕过保存校验，也不会驱动 door.unlock', async () => {
    const ruleId = insertRule({
      trigger: { type: 'face.rejected' },
      actions: [{ type: 'door.unlock', deviceId: doorId }],
    })

    const result = await trigger({ type: 'face.rejected', reason: 'no_match', triggerRef: 'challenge_negative_1' })
    expect(result.matched).toBe(true)
    expect(result.unlock).toBeNull()
    expect(result.runs[0]?.status).toBe('skipped')
    expect(result.runs[0]?.reason).toBe('invalid_door_trigger')
    expect(countRuns(ruleId)).toBe(1)

    const actionCount = db.prepare('select count(*) as count from automation_run_actions where run_id = (select id from automation_runs where rule_id = ?)').get(ruleId)
    expect(Number(actionCount.count)).toBe(0)
    const commandCount = db.prepare('select count(*) as count from device_commands').get()
    expect(Number(commandCount.count)).toBe(0)
  })
})
