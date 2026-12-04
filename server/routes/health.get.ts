import { sql } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  try {
    await (dbIsPg ? db.execute(sql`select 1`) : db.run(sql`select 1`))
    return { ok: true }
  } catch (err: any) {
    setResponseStatus(event, 503)
    return { ok: false, error: 'db unavailable' }
  }
})