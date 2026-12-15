import { eq } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const id = requireIntParam(event, 'id')
  const body = await readObjectBody(event)

  const rows = await db
    .select()
    .from(tables.persons)
    .where(eq(tables.persons.id, id))
    .limit(1)

  const person = rows[0]
  if (!person) {
    throw createError({ statusCode: 404, message: '人员不存在' })
  }

  // uid 是设备上报时的定位键，改动会让历史数据对不上，因此不允许修改
  if ('uid' in body && body.uid !== person.uid) {
    throw createError({ statusCode: 400, message: 'uid 不可修改' })
  }

  const updates: Record<string, unknown> = {}

  if ('name' in body) {
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name || name.length > 64) {
      throw createError({ statusCode: 400, message: 'name 不能为空，且不超过 64 个字符' })
    }
    updates.name = name
  }

  if ('status' in body) {
    if (body.status !== 'active' && body.status !== 'disabled' && body.status !== 'archived') {
      throw createError({ statusCode: 400, message: 'status 只能是 active、disabled 或 archived' })
    }
    updates.status = body.status
  }

  if ('department' in body) {
    updates.department = parseOptionalText(body.department, 'department', 128)
  }

  if ('meta' in body) {
    updates.meta = parseJsonObject(body.meta, 'meta')
  }

  if (Object.keys(updates).length === 0) {
    throw createError({ statusCode: 400, message: '没有可更新的字段' })
  }

  updates.updatedAt = new Date()
  await db.update(tables.persons).set(updates).where(eq(tables.persons.id, id))

  if (updates.status && updates.status !== person.status) {
    log.info('admin.person.status_changed', {
      by: admin.dbId,
      personId: id,
      from: person.status,
      to: updates.status,
    })
  }

  const updated = await db
    .select()
    .from(tables.persons)
    .where(eq(tables.persons.id, id))
    .limit(1)

  event.context.audit = {
    meta: {
      fields: Object.keys(updates).filter(field => field !== 'updatedAt'),
      ...(updates.status && updates.status !== person.status
        ? { status: { from: person.status, to: updates.status } }
        : {}),
    },
  }

  return { person: toAdminPerson(updated[0]) }
})
