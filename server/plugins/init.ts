import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

export default defineNitroPlugin(async () => {
  const dialect = dbIsPg ? 'pg' : 'sqlite'
  const folder = process.env.DB_MIGRATIONS_DIR
    ? resolve(process.env.DB_MIGRATIONS_DIR, dialect)
    : resolve(process.cwd(), 'server/db/migrations', dialect)

  if (!existsSync(folder)) {
    console.warn(`[db] 迁移目录不存在，跳过自动迁移: ${folder}`)
    return
  }

  try {
    await withRetry(async () => {
      if (dbIsPg) {
        const { migrate } = await import('drizzle-orm/node-postgres/migrator')
        await migrate(db, { migrationsFolder: folder })
      } else {
        const { migrate } = await import('drizzle-orm/better-sqlite3/migrator')
        migrate(db, { migrationsFolder: folder })
      }
    })
    console.log(`[db] 自动迁移完成 (${dialect})`)
  } catch (err) {
    console.error('[db] 自动迁移失败', err)
    throw err
  }
})
