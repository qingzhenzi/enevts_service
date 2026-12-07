export default defineOAuthMicrosoftEventHandler({
  config: {
    tenant: 'common'
  },

  async onSuccess(event, { user }) {
    await setUserSession(event, {
      user: {
        id: `microsoft:${user.id}`,
        provider: 'microsoft',
        name: user.displayName,
        email: user.mail || user.userPrincipalName
      }
    })

    return sendRedirect(event, '/')
  },

  onError(event, error) {
    console.error('[Microsoft OAuth]', error)

    return sendRedirect(event, '/login?error=microsoft')
  }
})