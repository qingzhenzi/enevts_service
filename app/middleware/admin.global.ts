/**
 * 后台路由守卫。
 *
 * 只是 UI 层的 UX 处理：真正的权限判断在每个 API handler 里（requireAdmin）。
 * 这里额外调一次 /api/me，是为了不信任 session 里的角色快照。
 */
export default defineNuxtRouteMiddleware(async (to) => {
  if (!to.path.startsWith('/admin')) return

  const { loggedIn } = useUserSession()
  if (!loggedIn.value) return navigateTo('/login')

  try {
    const requestFetch = useRequestFetch()
    const { user } = await requestFetch<{ user: { role?: string } | null }>('/api/me')
    if (user?.role !== 'admin' && user?.role !== 'superadmin') return navigateTo('/')
  } catch {
    return navigateTo('/login')
  }
})
