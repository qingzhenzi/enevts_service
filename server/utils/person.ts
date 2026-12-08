import { randomBytes } from 'node:crypto'
import { eq } from 'drizzle-orm'

export async function findPersonByUid(uid: string) {
  const rows = await db
    .select()
    .from(tables.persons)
    .where(eq(tables.persons.uid, uid))
    .limit(1)

  return rows[0]
}

export function newPersonCode() {
  return `per_${randomBytes(5).toString('hex')}`
}

export function toAdminPerson(row: Record<string, any>) {
  return {
    id: row.id,
    code: row.code ?? null,
    uid: row.uid,
    name: row.name,
    department: row.department ?? null,
    status: row.status,
    meta: row.meta ?? null,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  }
}
