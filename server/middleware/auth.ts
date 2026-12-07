const SKIP_PREFIXES = ['/_nuxt/', '/__nuxt', '/_ipx/', '/favicon.ico']

/**
 * 每个请求都以数据库为准刷新用户：
 * - 封禁后旧 cookie 立即失效
 * - 角色变更立即生效（session 里的 role 只是快照）
 * - 顺便把 status 带进 context，后台接口无需再查
 */
export default defineEventHandler(async (event) => {
  const session = await getUserSession(event)

  if (!session.user) {
    event.context.user = null
    return
  }

  const path = event.path
  if (SKIP_PREFIXES.some(prefix => path.startsWith(prefix))) {
    event.context.user = session.user
    return
  }

  const row = await findUserRowById(session.user.dbId)
  if (!row || row.status !== 'active') {
    await clearUserSession(event)
    event.context.user = null

    // 登出/登录相关路径不要拦截，避免清不掉 cookie 或重定向死循环
    if (path === '/login' || path.startsWith('/auth/')) return

    if (path.startsWith('/api/')) {
      throw createError({ statusCode: 401, message: '账号已停用' })
    }
    return sendRedirect(event, '/login?error=disabled')
  }

  event.context.user = toAppUser(row)
})
