export default defineNitroPlugin((nitroApp) => {
  nitroApp.hooks.hook('error', (error: any, { event }) => {
    log.error('request.error', {
      path: event ? redactUrl(event.path) : undefined,
      statusCode: error?.statusCode ?? 500,
      name: error?.name,
      message: error?.message,
      stack: error?.stack,
      cause: error?.cause?.message,
    })
  })
})