import { getRequestHeader, sendRedirect, setCookie } from 'nuxt/server'
import { I18N_LOCALE_COOKIE, LOCALE_COOKIE_MAX_AGE } from '../../../shared/i18n'

export default defineOAuthMicrosoftEventHandler({
  config: {
    tenant: process.env.NUXT_OAUTH_MICROSOFT_TENANT || 'common',
    userURL: 'https://graph.microsoft.com/v1.0/me?$select=id,displayName,mail,userPrincipalName,preferredLanguage,mobilePhone,businessPhones',
  },

  async onSuccess(event, { user }) {
    const externalId = String(user.id ?? '')

    if (!externalId) {
      return sendRedirect(event, '/login?error=microsoft')
    }

    const email = user.mail || user.userPrincipalName || ''
    const existing = await findUserById('microsoft:' + externalId)
    const settings = await getAppSettings()
    const superAdmin = isSuperAdminEmail(email)

    if (existing && existing.status === 'disabled') {
      return sendRedirect(event, '/login?error=disabled')
    }
    if (!existing && !settings.autoProvision && !superAdmin) {
      return sendRedirect(event, '/login?error=invite_only')
    }
    if (!superAdmin && settings.allowedEmailDomains.length > 0 && !isEmailDomainAllowed(email, settings.allowedEmailDomains)) {
      return sendRedirect(event, '/login?error=domain')
    }

    const locale = normalizeLocale(getRequestHeader(event, 'accept-language'))
      ?? normalizeLocale(user.preferredLanguage)

    const appUser = await upsertOAuthUser({
      provider: 'microsoft',
      externalId,
      name: user.displayName || user.userPrincipalName || externalId,
      email: user.mail || user.userPrincipalName || '',
      locale,
      phone: user.mobilePhone || user.businessPhones?.[0] || null,
    })

    await replaceUserSession(event, {
      user: appUser,
    })

    // OAuth 登录是 GET 回调，不在审计中间件的写请求规则内，须显式留痕（含自动开通新用户）。
    await recordAuditEvent({
      actorId: appUser.dbId ?? null,
      actorName: appUser.name || null,
      actorEmail: appUser.email || null,
      action: 'auth.login.microsoft',
      targetType: 'user',
      targetId: appUser.dbId ?? null,
      outcome: 'success',
      ip: (event.context as any).clientIp ?? null,
      requestId: (event.context as any).trace?.traceId ?? null,
      meta: { provisionedNewUser: !existing, superAdmin },
    })

    setCookie(event, I18N_LOCALE_COOKIE, resolveSupportedLocale(appUser.locale), {
      path: '/',
      sameSite: 'lax',
      maxAge: LOCALE_COOKIE_MAX_AGE,
    })

    return sendRedirect(event, '/')
  },

  onError(event, error) {
    console.error('[Microsoft OAuth]', error)

    void recordAuditEvent({
      action: 'auth.login.microsoft',
      targetType: 'user',
      outcome: 'failure',
      ip: (event.context as any).clientIp ?? null,
      requestId: (event.context as any).trace?.traceId ?? null,
      meta: { message: String((error as any)?.message ?? error).slice(0, 300) },
    })

    return sendRedirect(event, '/login?error=microsoft')
  }
})
