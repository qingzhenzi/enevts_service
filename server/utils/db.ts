import Database from 'better-sqlite3'
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3'
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import * as sqliteSchema from '../db/schema.sqlite'
import * as pgSchema from '../db/schema.pg'

const isPg = process.env.DB_DIALECT === 'pg'
const url = process.env.DATABASE_URL!
if (!url) throw new Error('DATABASE_URL 未设置')

function create() {
  if (isPg) {
    const pool = new Pool({
      connectionString: url,
      max: Number(process.env.DB_POOL_MAX ?? 10),
      min: 0,
      connectionTimeoutMillis: 5_000,       // 拿不到连接 5 秒就报错，不无限等
      idleTimeoutMillis: 30_000,
      maxLifetimeSeconds: 1800,             // 连接最多活 30 分钟，定期换新
      keepAlive: true,                      // TCP 保活，防止被中间设备悄悄断开
      keepAliveInitialDelayMillis: 10_000,
      statement_timeout: 15_000,            // 单条 SQL 最长 15 秒（服务端强制）
      query_timeout: 20_000,                // 客户端侧兜底
      idle_in_transaction_session_timeout: 30_000, // 事务开了不提交，30 秒后踢掉
      application_name: 'events_service',
      ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: true } : undefined,
    })
    // 空闲连接出错（比如数据库重启）会触发，不处理会让进程崩溃
    pool.on('error', (err) => console.error('[pg] 空闲连接错误:', err.message))
    return { client: pool, db: drizzlePg(pool, { schema: pgSchema }) }
  }

  mkdirSync(dirname(url), { recursive: true })
  const sqlite = new Database(url)
  sqlite.pragma('journal_mode = WAL')
  sqlite.pragma('synchronous = NORMAL')   // WAL 下推荐，性能好，断电最多丢最后几次提交
  sqlite.pragma('foreign_keys = ON')
  sqlite.pragma('busy_timeout = 5000')
  return { client: sqlite, db: drizzleSqlite(sqlite, { schema: sqliteSchema }) }
}

const g = globalThis as any
const conn = (g.__dbConn ??= create())

export const db: any = conn.db
export const dbClient: any = conn.client
export const dbIsPg = isPg
export const tables = (isPg ? pgSchema : sqliteSchema) as typeof sqliteSchema