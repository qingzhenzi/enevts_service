export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const id = requireIntParam(event, 'id')

  const person = await findPersonById(id)
  if (!person) {
    throw createError({ statusCode: 404, message: '人员不存在' })
  }

  const result = await deleteFaceSubject({ person, admin })

  log.info('admin.face.deleted', {
    by: admin.dbId,
    personId: id,
    already: result.already,
  })

  event.context.audit = { meta: { already: result.already, deletedAt: result.deletedAt ?? null } }

  return { ok: true, ...result }
})
