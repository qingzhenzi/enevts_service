import { eq } from 'drizzle-orm'

export async function findPersonByUid(uid: string) {
  const rows = await db
    .select()
    .from(tables.persons)
    .where(eq(tables.persons.uid, uid))
    .limit(1)

  return rows[0]
}

export function toAdminPerson(row: Record<string, any>) {
  return {
    id: row.id,
    uid: row.uid,
    name: row.name,
    department: row.department ?? null,
    status: row.status,
    meta: row.meta ?? null,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  }
}
