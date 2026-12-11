import { desc, eq } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  await requireAdmin(event)
  const id = requireIntParam(event, 'id')

  const person = await findPersonById(id)
  if (!person) {
    throw createError({ statusCode: 404, message: '人员不存在' })
  }

  const subject = await findFaceSubjectByPersonId(id)
  const audits = await db
    .select()
    .from(tables.faceAuditEvents)
    .where(eq(tables.faceAuditEvents.personId, id))
    .orderBy(desc(tables.faceAuditEvents.createdAt))
    .limit(20)

  return {
    person: toAdminPerson(person),
    face: toAdminFace(subject),
    audits: audits.map(row => ({
      id: row.id,
      action: row.action,
      outcome: row.outcome,
      deviceId: row.deviceId ?? null,
      actorId: row.actorId ?? null,
      meta: row.meta ?? null,
      createdAt: toIso(row.createdAt),
    })),
  }
})
