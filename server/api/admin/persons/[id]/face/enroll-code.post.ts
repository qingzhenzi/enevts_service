export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const id = requireIntParam(event, 'id')
  const body = await readObjectBody(event)

  if (body.consent !== true) {
    throw createError({
      statusCode: 400,
      message: '必须记录人脸信息的单独同意后才能生成登记码',
      data: { code: 'consent_required' },
    })
  }

  const consentVersion = parseOptionalText(body.consentVersion, 'consentVersion', 64) ?? 'v1'
  const consentNote = parseOptionalText(body.consentNote, 'consentNote', 500)

  const retentionDays = body.retentionDays === undefined || body.retentionDays === null
    ? 365
    : Number(body.retentionDays)
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
    throw createError({ statusCode: 400, message: 'retentionDays 需为 1-3650 的整数' })
  }

  const rawGroup = body.groupId === undefined || body.groupId === null || body.groupId === ''
    ? 'default'
    : String(body.groupId).trim()
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(rawGroup)) {
    throw createError({ statusCode: 400, message: 'groupId 只能是 1-64 位字母、数字、下划线、点、冒号或短横线' })
  }

  const person = await findPersonById(id)
  if (!person) {
    throw createError({ statusCode: 404, message: '人员不存在' })
  }
  if (person.status !== 'active') {
    throw createError({ statusCode: 422, message: '人员已停用或归档，不能录入人脸' })
  }

  const enrollment = await createFaceEnrollment({
    person,
    admin,
    consentVersion,
    consentNote,
    retentionDays,
    groupId: rawGroup,
  })

  log.info('admin.face.enroll_code_created', {
    by: admin.dbId,
    personId: id,
    subjectId: enrollment.subjectId,
    groupId: enrollment.groupId,
    consentVersion,
  })

  event.context.audit = {
    meta: { subjectId: enrollment.subjectId, groupId: enrollment.groupId, consentVersion },
  }

  return {
    ok: true,
    enrollment,
    warning: '登记码只显示一次，请在有效期内到门禁终端完成人脸采集',
  }
})
