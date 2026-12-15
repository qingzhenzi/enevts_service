import { eq } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const dbId = requireIntParam(event, 'id')
  const body = await readObjectBody(event)

  if (!isUserRole(body.role)) {
    throw createError({ statusCode: 400, message: 'role 只能是 user 或 admin' })
  }
  const role = body.role

  if (dbId === admin.dbId) {
    throw createError({ statusCode: 409, message: '不能修改自己的角色，请让另一位管理员操作' })
  }

  const target = await findUserRowById(dbId)
  if (!target) {
    throw createError({ statusCode: 404, message: '用户不存在' })
  }

  const targetRole = effectiveRole(target)

  // 超管是系统保留角色，任何接口都不能改
  if (targetRole === 'superadmin') {
    throw createError({ statusCode: 409, message: '超级管理员由系统配置，不能在系统内修改' })
  }

  if (targetRole === role) {
    event.context.audit = { skip: true }
    return { user: toAdminUser(target) }
  }

  if (targetRole === 'admin' && role === 'user') {
    if (isBootstrapAdmin(target.email)) {
      throw createError({
        statusCode: 409,
        message: '该账号由 ADMIN_EMAILS 强制为管理员，请先从环境变量里移除',
      })
    }
    if (await countAdmins() <= 1) {
      throw createError({ statusCode: 409, message: '不能降级最后一个管理员' })
    }
  }

  await db
    .update(tables.users)
    .set({ role })
    .where(eq(tables.users.id, dbId))

  log.info('admin.user.role_changed', {
    by: admin.dbId,
    target: dbId,
    from: targetRole,
    to: role,
  })

  event.context.audit = {
    meta: { from: targetRole, to: role, email: target.email ?? null },
  }

  return { user: toAdminUser({ ...target, role }) }
})
