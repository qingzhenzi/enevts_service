export default defineNitroPlugin((nitroApp) => {
  const timer = setInterval(() => {
    sweepStaleDeviceSessions().catch((err: any) => {
      log.error('device.sessions.sweep_failed', { message: err?.message })
    })
  }, 60_000)

  // 不要让定时器拖住进程退出
  timer.unref?.()

  nitroApp.hooks.hook('close', () => clearInterval(timer))
})
