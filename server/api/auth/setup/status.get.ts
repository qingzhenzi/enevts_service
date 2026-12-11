import { sql } from 'drizzle-orm'

export default defineEventHandler(async () => {
  const counted = await db
    .select({ count: sql<number>`count(*)` })
    .from(tables.users)

  return {
    available: Number(counted[0]?.count ?? 0) === 0,
    setupTokenRequired: Boolean(process.env.SETUP_TOKEN),
  }
})
