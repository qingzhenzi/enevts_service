import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { resolve } from 'node:path'

export interface TraceCtx {
  traceId: string
  spanId: string
  parentSpanId: string | null
  clientIp?: string
  userId?: number | string | null
}

export const traceStore = new AsyncLocalStorage<TraceCtx>()
export const currentTrace = () => traceStore.getStore()

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/

export function parseTraceparent(v?: string | string[]) {
  if (typeof v !== 'string') return null
  const m = TRACEPARENT.exec(v.trim().toLowerCase())
  if (!m) return null
  const traceId = m[1]
  const parentSpanId = m[2]
  if (!traceId || !parentSpanId || /^0+$/.test(traceId) || /^0+$/.test(parentSpanId)) return null
  return { traceId, parentSpanId }
}

export const newTraceId = () => randomBytes(16).toString('hex')
export const newSpanId = () => randomBytes(8).toString('hex')

// 给对外请求带上 traceparent
export function traceHeaders(): Record<string, string> {
  const t = currentTrace()
  return t ? { traceparent: `00-${t.traceId}-${t.spanId}-01` } : {}
}

// ---- 文件日志：按天切分，只写本地文件，不影响 stdout ----
const LOG_DIR = resolve(process.env.LOG_DIR || 'logs')
const LOG_TO_FILE = process.env.LOG_TO_FILE !== 'false'
const LOG_RETENTION_DAYS = Number(process.env.LOG_RETENTION_DAYS ?? 14)

const fds: Record<string, number> = {}
let currentDay = ''

function cleanupOldLogs() {
  if (!Number.isFinite(LOG_RETENTION_DAYS) || LOG_RETENTION_DAYS <= 0) return
  const cutoff = Date.now() - LOG_RETENTION_DAYS * 86_400_000
  try {
    for (const name of readdirSync(LOG_DIR)) {
      if (!name.endsWith('.log')) continue
      const file = resolve(LOG_DIR, name)
      try {
        if (statSync(file).mtimeMs < cutoff) unlinkSync(file)
      } catch {}
    }
  } catch {}
}

function writeFileLog(level: 'debug' | 'info' | 'warn' | 'error', line: string) {
  if (!LOG_TO_FILE) return
  const day = new Date().toISOString().slice(0, 10)
  if (day !== currentDay) {
    for (const name of Object.keys(fds)) {
      const fd = fds[name]
      try { if (fd !== undefined) closeSync(fd) } catch {}
      delete fds[name]
    }
    currentDay = day
    try { mkdirSync(LOG_DIR, { recursive: true }); cleanupOldLogs() } catch {}
  }
  const name = level === 'error' ? `error-${day}.log` : `app-${day}.log`
  try {
    fds[name] ??= openSync(resolve(LOG_DIR, name), 'a')
    writeSync(fds[name], line + '\n')
  } catch (e: any) {
    process.stderr.write(`[log] 写文件失败: ${e?.message}\n`)
  }
}

// 统一日志入口：自动带 traceId，每行一条 JSON
export const log = {
  write(level: 'debug' | 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}) {
    const t = currentTrace()
    const line = JSON.stringify({
      ts: new Date().toISOString(), level, msg,
      traceId: t?.traceId, spanId: t?.spanId, user: t?.userId ?? null,
      ...extra,
    })
    ;(level === 'error' ? process.stderr : process.stdout).write(line + '\n')
    writeFileLog(level, line)
  },
  info: (m: string, e?: Record<string, unknown>) => log.write('info', m, e),
  warn: (m: string, e?: Record<string, unknown>) => log.write('warn', m, e),
  error: (m: string, e?: Record<string, unknown>) => log.write('error', m, e),
}

// 去掉查询字符串里的敏感参数
const SENSITIVE = /([?&](?:token|access_token|password|secret|key|code|sig|signature)=)[^&]*/gi
export const redactUrl = (u: string) => u.replace(SENSITIVE, '$1[REDACTED]')