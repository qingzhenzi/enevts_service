import { existsSync } from 'node:fs'
import { defineConfig } from 'drizzle-kit'

if (existsSync('.env')) process.loadEnvFile('.env')

const url = process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL 未设置')

export default defineConfig(
  process.env.DB_DIALECT === 'pg'
    ? {
        dialect: 'postgresql',
        schema: './server/db/schema.pg.ts',
        out: './server/db/migrations/pg',
        dbCredentials: { url },
      }
    : {
        dialect: 'sqlite',
        schema: './server/db/schema.sqlite.ts',
        out: './server/db/migrations/sqlite',
        dbCredentials: { url },
      },
)
