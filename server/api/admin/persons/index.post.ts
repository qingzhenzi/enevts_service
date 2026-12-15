import { eq } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const body = await readObjectBody(event)

  let uid = typeof body.uid === 'string' ? body.uid.trim() : ''
  const generatedUid = !uid
  if (uid && !/^\S{1,64}$/.test(uid)) {
    throw createError({ statusCode: 400, message: 'uid 需为 1-64 个字符，且不能包含空白' })
  }
  if (generatedUid) uid = newPersonUid()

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

  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await db
      .select({ id: tables.persons.id })
      .from(tables.persons)
      .where(eq(tables.persons.uid, uid))
      .limit(1)

    if (!existing[0]) break
    if (!generatedUid) {
      throw createError({ statusCode: 409, message: `uid 已存在: ${uid}` })
    }
    uid = newPersonUid()
    if (attempt === 4) {
      throw createError({ statusCode: 503, message: '自动生成 uid 失败，请重试' })
    }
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

  event.context.audit = {
    targetType: 'person',
    targetId: person.id,
    meta: { code: person.code, uid: person.uid, name: person.name },
  }

  return { person: toAdminPerson(person) }
})
