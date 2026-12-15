import { eq } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const dbId = requireIntParam(event, 'id')
  const body = await readObjectBody(event)

  if (body.status !== 'active' && body.status !== 'disabled') {
    throw createError({ statusCode: 400, message: 'status 只能是 active 或 disabled' })
  }
  const status = body.status

  if (dbId === admin.dbId) {
    throw createError({ statusCode: 409, message: '不能封禁自己，请让另一位管理员操作' })
  }

  const target = await findUserRowById(dbId)
  if (!target) {
    throw createError({ statusCode: 404, message: '用户不存在' })
  }

  const targetRole = effectiveRole(target)

  if (targetRole === 'superadmin') {
    throw createError({ statusCode: 409, message: '超级管理员不能被封禁' })
  }

  if (status === 'disabled' && isAdminRole(targetRole) && await countAdmins() <= 1) {
    throw createError({ statusCode: 409, message: '不能封禁最后一个管理员' })
  }

  if (target.status === status) {
    event.context.audit = { skip: true }
    return { user: toAdminUser(target) }
  }

  await db
    .update(tables.users)
    .set({ status })
    .where(eq(tables.users.id, dbId))

  log.info('admin.user.status_changed', {
    by: admin.dbId,
    target: dbId,
    from: target.status ?? 'active',
    to: status,
  })

  event.context.audit = {
    meta: { from: target.status ?? 'active', to: status, email: target.email ?? null },
  }

  return { user: toAdminUser({ ...target, status }) }
})
