export default defineNitroPlugin((nitroApp) => {
  nitroApp.hooks.hook('error', (error: any, { event }) => {
    const statusCode = error?.statusCode ?? 500
    const payload = {
      path: event ? redactUrl(event.path) : undefined,
      statusCode,
      name: error?.name,
      message: error?.message,
      // 4xx 是客户端问题，不需要堆栈；5xx 才留完整堆栈
      stack: statusCode >= 500 ? error?.stack : undefined,
      cause: statusCode >= 500 ? error?.cause?.message : undefined,
    }

    if (statusCode >= 400 && statusCode < 500) {
      log.warn('request.error', payload)
    } else {
      log.error('request.error', payload)
    }
  })
})