import Database from 'better-sqlite3'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS face_templates (
  subject_id          TEXT PRIMARY KEY,
  group_id            TEXT NOT NULL DEFAULT 'default',
  status              TEXT NOT NULL DEFAULT 'active',
  template_version    INTEGER NOT NULL,
  model               TEXT NOT NULL,
  dim                 INTEGER NOT NULL,
  key_wrapped         TEXT NOT NULL,
  template_ciphertext TEXT NOT NULL,
  enrolled_at         INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  last_attempt_at     INTEGER,
  last_verified_at    INTEGER,
  verify_count        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ticket_uses (
  jti        TEXT PRIMARY KEY,
  purpose    TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ticket_uses_expires_idx ON ticket_uses(expires_at);

-- 回执幂等缓存：终端重传同一张图时直接返回上次签好的回执，避免重复登记/重复计费，
-- 也不用把 jti 退回去（jti 仍然一次性）。不同图复用同一 jti 仍然算重放。
CREATE TABLE IF NOT EXISTS receipt_cache (
  jti          TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  receipt      TEXT NOT NULL,
  http_status  INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS receipt_cache_expires_idx ON receipt_cache(expires_at);
CREATE INDEX IF NOT EXISTS face_templates_group_idx ON face_templates(group_id, status);

CREATE TABLE IF NOT EXISTS audit_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_id  TEXT,
  action      TEXT NOT NULL,
  outcome     TEXT NOT NULL,
  device_ref  TEXT,
  ticket_jti  TEXT,
  created_at  INTEGER NOT NULL,
  meta        TEXT
);
CREATE INDEX IF NOT EXISTS audit_events_subject_idx ON audit_events(subject_id, created_at);
CREATE INDEX IF NOT EXISTS audit_events_created_idx ON audit_events(created_at);

-- 管理面通过控制面写入的运行时配置（如 1:N 开关/白名单）。
-- 值一律存 JSON；进程启动时读回覆盖环境变量默认值，因此重启后仍生效。
CREATE TABLE IF NOT EXISTS face_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`

export interface FaceTemplateRow {
  subject_id: string
  group_id: string
  status: string
  template_version: number
  model: string
  dim: number
  key_wrapped: string
  template_ciphertext: string
  enrolled_at: number
  updated_at: number
  last_attempt_at: number | null
  last_verified_at: number | null
  verify_count: number
}

export interface ReceiptCacheRow {
  jti: string
  request_hash: string
  receipt: string
  http_status: number
  expires_at: number
}

export interface AuditEvent {
  subjectId?: string | null
  action: string
  outcome: string
  deviceRef?: string | null
  ticketJti?: string | null
  meta?: Record<string, unknown> | null
}

export interface FaceStats {
  total: number
  active: number
  verifiedTotal: number
  lastEnrolledAt: number | null
  lastVerifiedAt: number | null
}

/**
 * 人脸服务的独立数据库。它不引用控制面的库/表，只存 subject_id 和密文模板。
 * secure_delete 让删除的行在页内被覆写；WAL 在删除后 checkpoint+truncate。
 */
export class FaceStore {
  readonly db: Database.Database
  private readonly vacuumOnDelete: boolean

  constructor(path: string, options: { vacuumOnDelete?: boolean } = {}) {
    mkdirSync(dirname(path), { recursive: true })

    this.db = new Database(path)
    this.vacuumOnDelete = options.vacuumOnDelete ?? false

    // 模板库只允许运行用户读写；目录权限由部署方控制
    try {
      chmodSync(path, 0o600)
    } catch {
      // 某些文件系统（如只读挂载）不支持 chmod，不阻断启动
    }

    this.db.pragma('journal_mode = WAL')
    this.db.pragma('synchronous = FULL')
    this.db.pragma('foreign_keys = ON')
    this.db.pragma('busy_timeout = 5000')
    this.db.pragma('secure_delete = ON')
    this.db.exec(SCHEMA)
    this.ensureGroupColumn()
  }

  /** 旧库升级：SQLite 不支持 ALTER COLUMN，但加带默认值的列可以直接 ADD */
  private ensureGroupColumn() {
    const columns = this.db.prepare('PRAGMA table_info(face_templates)').all() as Array<{ name: string }>
    if (!columns.some(column => column.name === 'group_id')) {
      this.db.exec("ALTER TABLE face_templates ADD COLUMN group_id TEXT NOT NULL DEFAULT 'default'")
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS face_templates_group_idx ON face_templates(group_id, status)')
  }

  getTemplate(subjectId: string): FaceTemplateRow | undefined {
    return this.db
      .prepare('SELECT * FROM face_templates WHERE subject_id = ?')
      .get(subjectId) as FaceTemplateRow | undefined
  }

  upsertTemplate(input: {
    subjectId: string
    groupId: string
    templateVersion: number
    model: string
    dim: number
    keyWrapped: string
    ciphertext: string
  }): FaceTemplateRow {
    const now = Math.floor(Date.now() / 1000)
    this.db.prepare(`
      INSERT INTO face_templates
        (subject_id, group_id, status, template_version, model, dim, key_wrapped, template_ciphertext, enrolled_at, updated_at, verify_count)
      VALUES
        (@subjectId, @groupId, 'active', @templateVersion, @model, @dim, @keyWrapped, @ciphertext, @now, @now, 0)
      ON CONFLICT(subject_id) DO UPDATE SET
        group_id = excluded.group_id,
        status = 'active',
        template_version = excluded.template_version,
        model = excluded.model,
        dim = excluded.dim,
        key_wrapped = excluded.key_wrapped,
        template_ciphertext = excluded.template_ciphertext,
        enrolled_at = excluded.enrolled_at,
        updated_at = excluded.updated_at,
        last_attempt_at = NULL,
        last_verified_at = NULL,
        verify_count = 0
    `).run({
      subjectId: input.subjectId,
      groupId: input.groupId,
      templateVersion: input.templateVersion,
      model: input.model,
      dim: input.dim,
      keyWrapped: input.keyWrapped,
      ciphertext: input.ciphertext,
      now,
    })

    const row = this.getTemplate(input.subjectId)
    if (!row) throw new Error('模板写入后读取失败')
    return row
  }

  countTemplatesByGroup(groupId: string): number {
    const row = this.db.prepare(
      "SELECT count(*) AS count FROM face_templates WHERE group_id = ? AND status = 'active'",
    ).get(groupId) as { count: number }
    return Number(row.count ?? 0)
  }

  listTemplatesByGroup(groupId: string, limit: number): FaceTemplateRow[] {
    return this.db.prepare(`
      SELECT * FROM face_templates
      WHERE group_id = ? AND status = 'active'
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(groupId, limit) as FaceTemplateRow[]
  }

  markAttempt(subjectId: string, matched: boolean): void {
    const now = Math.floor(Date.now() / 1000)
    if (matched) {
      this.db.prepare(`
        UPDATE face_templates
        SET last_attempt_at = ?, last_verified_at = ?, verify_count = verify_count + 1
        WHERE subject_id = ?
      `).run(now, now, subjectId)
    } else {
      this.db.prepare(`
        UPDATE face_templates
        SET last_attempt_at = ?, verify_count = verify_count + 1
        WHERE subject_id = ?
      `).run(now, subjectId)
    }
  }

  /** 删除模板；返回是否真的删到了行。随后 checkpoint，尽量清掉 WAL 里的旧页 */
  deleteTemplate(subjectId: string): boolean {
    const result = this.db.prepare('DELETE FROM face_templates WHERE subject_id = ?').run(subjectId)
    if (result.changes > 0) this.secureCheckpoint()
    return result.changes > 0
  }

  private secureCheckpoint(): void {
    try {
      this.db.pragma('wal_checkpoint(TRUNCATE)')
    } catch {
      // checkpoint 失败不影响删除结果，下一次写入还会重试
    }
    if (this.vacuumOnDelete) {
      try {
        this.db.exec('VACUUM')
      } catch {
        // VACUUM 需要额外空间/独占锁；失败时 secure_delete 已经覆写了页内数据
      }
    }
  }

  /**
   * 读回执缓存。返回 undefined 表示这个 jti 没有成功回执；
   * 调用方仍需自己判断 expires_at 是否过期（过期后按已消费处理）。
   */
  getReceipt(jti: string): ReceiptCacheRow | undefined {
    return this.db
      .prepare('SELECT * FROM receipt_cache WHERE jti = ?')
      .get(jti) as ReceiptCacheRow | undefined
  }

  /**
   * 写入回执缓存。先清掉过期一小时以上的记录，避免表无限增长；
   * INSERT OR IGNORE 保证并发下不会覆盖已有回执。
   */
  putReceipt(input: {
    jti: string
    requestHash: string
    receipt: string
    httpStatus: number
    expiresAt: number
  }): void {
    const now = Math.floor(Date.now() / 1000)
    this.db.prepare('DELETE FROM receipt_cache WHERE expires_at < ?').run(now - 3_600)
    this.db.prepare(`
      INSERT OR IGNORE INTO receipt_cache (jti, request_hash, receipt, http_status, expires_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(input.jti, input.requestHash, input.receipt, input.httpStatus, input.expiresAt)
  }

  /**
   * 票据 jti 一次性消费。返回 false 表示重放。
   * 先清掉过期记录，避免表无限增长；jti 在票据有效期内唯一即可。
   */
  consumeTicket(jti: string, purpose: string, expiresAt: number): boolean {
    const now = Math.floor(Date.now() / 1000)
    this.db.prepare('DELETE FROM ticket_uses WHERE expires_at < ?').run(now - 3_600)

    const result = this.db.prepare(`
      INSERT OR IGNORE INTO ticket_uses (jti, purpose, expires_at, used_at)
      VALUES (?, ?, ?, ?)
    `).run(jti, purpose, expiresAt, now)

    return result.changes === 1
  }

  audit(event: AuditEvent): void {
    this.db.prepare(`
      INSERT INTO audit_events (subject_id, action, outcome, device_ref, ticket_jti, created_at, meta)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.subjectId ?? null,
      event.action,
      event.outcome,
      event.deviceRef ?? null,
      event.ticketJti ?? null,
      Math.floor(Date.now() / 1000),
      event.meta ? JSON.stringify(event.meta) : null,
    )
  }

  /** 读取持久化的运行时配置；返回 undefined 表示从未写入（沿用环境变量默认值） */
  getSetting(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM face_settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined
    return row?.value
  }

  /** 批量写入运行时配置；单事务，避免只写了一半 */
  putSettings(entries: Record<string, string>): void {
    const now = Math.floor(Date.now() / 1000)
    const statement = this.db.prepare(`
      INSERT INTO face_settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `)
    const write = this.db.transaction((items: Array<[string, string]>) => {
      for (const [key, value] of items) statement.run(key, value, now)
    })
    write(Object.entries(entries))
  }

  stats(): FaceStats {
    const row = this.db.prepare(`
      SELECT
        count(*) AS total,
        sum(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
        sum(verify_count) AS verified_total,
        max(enrolled_at) AS last_enrolled_at,
        max(last_verified_at) AS last_verified_at
      FROM face_templates
    `).get() as Record<string, number | null>

    return {
      total: Number(row.total ?? 0),
      active: Number(row.active ?? 0),
      verifiedTotal: Number(row.verified_total ?? 0),
      lastEnrolledAt: row.last_enrolled_at ? Number(row.last_enrolled_at) : null,
      lastVerifiedAt: row.last_verified_at ? Number(row.last_verified_at) : null,
    }
  }

  /** 该票据最近是否已有审计行（质量/模型不匹配等辅助断言会先按错误码审计再抛错，避免重复记账） */
  hasRecentAuditForTicket(jti: string): boolean {
    const cutoff = Math.floor(Date.now() / 1000) - 30
    const row = this.db.prepare('SELECT 1 AS hit FROM audit_events WHERE ticket_jti = ? AND created_at >= ? LIMIT 1')
      .get(jti, cutoff) as { hit: number } | undefined
    return row !== undefined
  }

  /**
   * 人脸验证/识别统计（概览页运行分析）：按动作 × 结果分类计数，并按设备、失败原因拆分。
   * 成功 = match / identified；重复 = 回执重放（receipt_replayed）与票据复用（ticket_reused）；
   * 其余皆失败，失败原因取 outcome，outcome=error 时取 meta.reason（具体错误码）。
   */
  verifyStats(sinceSec: number) {
    const since = Number.isFinite(sinceSec) && sinceSec > 0 ? Math.floor(sinceSec) : 0
    const rows = this.db.prepare(`
      SELECT action, outcome, device_ref, meta FROM audit_events
      WHERE action IN ('verify', 'identify') AND created_at >= ?
    `).all(since) as Array<{ action: string, outcome: string, device_ref: string | null, meta: string | null }>

    const successOutcomes = new Set(['match', 'identified'])
    const duplicateOutcomes = new Set(['receipt_replayed', 'ticket_reused'])
    const actions: Record<string, { success: number, failure: number, duplicates: number, total: number }> = {
      verify: { success: 0, failure: 0, duplicates: 0, total: 0 },
      identify: { success: 0, failure: 0, duplicates: 0, total: 0 },
    }
    const reasonMap = new Map<string, number>()
    const deviceMap = new Map<string, { deviceRef: string | null, action: string, success: number, failure: number, duplicates: number }>()

    for (const row of rows) {
      const bucket = actions[row.action] ?? (actions[row.action] = { success: 0, failure: 0, duplicates: 0, total: 0 })
      bucket.total++
      const kind = successOutcomes.has(row.outcome)
        ? 'success' as const
        : duplicateOutcomes.has(row.outcome) ? 'duplicates' as const : 'failure' as const
      bucket[kind]++

      if (kind === 'failure') {
        let reason = row.outcome
        if (row.outcome === 'error' && row.meta) {
          try {
            const meta = JSON.parse(row.meta) as { reason?: unknown }
            if (typeof meta.reason === 'string' && meta.reason) reason = meta.reason
          } catch { /* meta 损坏时用 outcome 兜底 */ }
        }
        const key = `${row.action}\u0000${reason}`
        reasonMap.set(key, (reasonMap.get(key) ?? 0) + 1)
      }

      const deviceKey = `${row.device_ref ?? ''}\u0000${row.action}`
      const device = deviceMap.get(deviceKey) ?? { deviceRef: row.device_ref, action: row.action, success: 0, failure: 0, duplicates: 0 }
      device[kind]++
      deviceMap.set(deviceKey, device)
    }

    return {
      since,
      actions,
      byReason: [...reasonMap.entries()]
        .map(([key, count]) => {
          const [action, reason] = key.split('\u0000')
          return { action: action ?? '', reason: reason ?? '', count }
        })
        .sort((a, b) => b.count - a.count),
      byDevice: [...deviceMap.values()],
    }
  }

  pruneAudit(days: number): number {
    if (!Number.isFinite(days) || days <= 0) return 0
    const cutoff = Math.floor(Date.now() / 1000) - Math.floor(days * 86_400)
    const result = this.db.prepare('DELETE FROM audit_events WHERE created_at < ?').run(cutoff)
    return result.changes
  }

  close(): void {
    try {
      this.db.pragma('wal_checkpoint(TRUNCATE)')
    } catch {
      // 关闭阶段忽略
    }
    this.db.close()
  }
}
