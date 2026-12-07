import type { H3Event } from 'h3'

/**
 * 管理员校验（普通管理员或超级管理员）。
 *
 * 回表而不是信 session：session 里是登录时的快照，降权/封禁后必须立即失效。
 */
export async function requireAdmin(event: H3Event): Promise<AppUser> {
  const { user } = await requireUserSession(event)
  const fresh = await findUserById(user.id)

  if (!fresh || fresh.status !== 'active' || !isAdminRole(fresh.role)) {
    throw createError({ statusCode: 403, message: '需要管理员权限' })
  }

  // 让后续日志/审计拿到最新用户
  event.context.user = fresh
  return fresh
}
