import { dbClient, dbIsPg } from '~~/server/utils/db'

/**
 * 探活接口：只验证进程活着且数据库可读，不暴露任何配置/密钥。
 * 容器 healthcheck、反代检查、外部监控都用它。
 * 兼容旧字段 `ok`，并额外返回 db / uptimeSec / checkMs。
 */
export default defineEventHandler(async (event) => {
  const startedAt = Date.now()

  try {
    if (dbIsPg) {
      await dbClient.query('select 1')
    } else {
      dbClient.prepare('select 1').get()
    }
  } catch (err) {
    console.error('[health] db check failed:', (err as Error).message)
    setResponseStatus(event, 503)
    return { ok: false, status: 'error', error: 'db unavailable', db: dbIsPg ? 'pg' : 'sqlite' }
  }

  return {
    ok: true,
    status: 'ok',
    db: dbIsPg ? 'pg' : 'sqlite',
    uptimeSec: Math.round(process.uptime()),
    checkMs: Date.now() - startedAt,
  }
})
