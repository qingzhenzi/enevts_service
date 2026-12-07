export default defineEventHandler(async (event) => {
  await requireAdmin(event)

  const settings = await getAppSettings()

  const rows = await db
    .select({ email: tables.users.email, role: tables.users.role })
    .from(tables.users)
  const superAdminCount = rows.filter(row => effectiveRole(row) === 'superadmin').length
  const superAdminFromEnv = (process.env.SUPER_ADMIN_EMAILS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .length > 0

  return {
    settings,
    tenant: process.env.NUXT_OAUTH_MICROSOFT_TENANT || 'common',
    superAdminConfigured: superAdminCount > 0,
    superAdminCount,
    superAdminFromEnv,
    defaults: defaultAppSettings(),
  }
})
