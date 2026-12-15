export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const body = await readObjectBody(event)

  if (typeof body.enabled !== 'boolean') {
    throw createError({ statusCode: 400, message: 'enabled 必须是布尔值', data: { code: 'bad_face_identify_config' } })
  }

  const groups = body.groups === undefined || body.groups === null ? [] : body.groups
  if (!Array.isArray(groups)) {
    throw createError({ statusCode: 400, message: 'groups 必须是字符串数组', data: { code: 'bad_face_identify_config' } })
  }

  const result = await updateFaceIdentifyConfig({
    enabled: body.enabled,
    groups,
    admin,
  })

  log.info('admin.face.identify.updated', {
    by: admin.dbId,
    enabled: result.enabled,
    groups: result.groups,
  })

  event.context.audit = {
    meta: { enabled: result.enabled, groups: result.groups },
  }

  return { ok: true, identifyEnabled: result.enabled, identifyGroups: result.groups }
})
