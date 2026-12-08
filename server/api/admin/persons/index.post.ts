import { eq } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const body = await readObjectBody(event)

  const uid = typeof body.uid === 'string' ? body.uid.trim() : ''
  if (!/^\S{1,64}$/.test(uid)) {
    throw createError({ statusCode: 400, message: 'uid 必填，1-64 个字符，不能包含空白' })
  }

  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name || name.length > 64) {
    throw createError({ statusCode: 400, message: 'name 必填，且不超过 64 个字符' })
  }

  const status = body.status ?? 'active'
  if (status !== 'active' && status !== 'disabled') {
    throw createError({ statusCode: 400, message: 'status 只能是 active 或 disabled' })
  }

  const department = parseOptionalText(body.department, 'department', 128)
  const meta = parseJsonObject(body.meta, 'meta')

  const existing = await db
    .select({ id: tables.persons.id })
    .from(tables.persons)
    .where(eq(tables.persons.uid, uid))
    .limit(1)
  if (existing[0]) {
    throw createError({ statusCode: 409, message: `uid 已存在: ${uid}` })
  }

  const now = new Date()
  const rows = await db.insert(tables.persons).values({
    code: newPersonCode(),
    uid,
    name,
    department,
    status,
    meta,
    createdAt: now,
    updatedAt: now,
  }).returning()

  const person = rows[0]
  log.info('admin.person.created', {
    by: admin.dbId,
    personId: person.id,
    uid: person.uid,
  })

  return { person: toAdminPerson(person) }
})
