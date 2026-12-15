export default defineNitroPlugin((nitroApp) => {
  nitroApp.hooks.hook('afterResponse', async (event, response) => {
    try {
      await auditSuccessfulRequest(event, response)
    } catch (err) {
      log.error('audit.response_failed', { error: String((err as Error)?.message ?? err) })
    }
  })

  nitroApp.hooks.hook('error', async (error, context) => {
    const event = (context as any)?.event
    if (!event) return
    try {
      await auditFailedRequest(error, event)
    } catch (err) {
      log.error('audit.error_failed', { error: String((err as Error)?.message ?? err) })
    }
  })
})
