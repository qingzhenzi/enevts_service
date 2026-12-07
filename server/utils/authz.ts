import type { H3Event } from 'h3'

/**
 * 管理员校验。
 *
 * 关键：session 里存的是登录那一刻的用户快照，后台把某人降权后，
 * 他手里的 cookie 里仍然是 role=admin，直到重新登录。所以这里必须回表读，
 * 不能 `session.user.role === 'admin'` 了事。
 */
export async function requireAdmin(event: H3Event): Promise<AppUser> {
  const { user } = await requireUserSession(event)
  const fresh = await findUserById(user.id)

  if (!fresh || fresh.role !== 'admin') {
    throw createError({ statusCode: 403, message: '需要管理员权限' })
  }

  // 让后续日志/审计拿到最新用户
  event.context.user = fresh
  return fresh
}
