import { recoverAutomationRuns, sweepAutomation } from '~~/server/utils/automation/engine'
import { log } from '~~/server/utils/trace'

/**
 * 联动引擎的后台维护（设计 §6.3、§6.5）。
 *
 * - 启动时把上一个进程残留的 queued/running run 收尾为 expired(process_restart)：
 *   绝不重放开锁，避免重启后突然开门；运行记录仍可解释。
 * - 每 30s 扫描过期 action：门锁 → timed_out(ack_timeout)/unknown，灯/音响 → expired，
 *   并唤醒对应的长轮询 waiter。
 * - 定时器 unref，不拖住进程退出。
 */
export default defineNitroPlugin((nitroApp) => {
  // 开发环境 HMR/重复加载时只恢复一次，避免把正在跑的 run 误标为 expired
  const globalRef = globalThis as any
  if (!globalRef.__automationRecoveryStarted) {
    globalRef.__automationRecoveryStarted = true
    void (async () => {
      try {
        await (globalThis as any).__dbReady
        await recoverAutomationRuns()
      } catch (err) {
        log.warn('automation.plugin.recover_failed', { message: (err as Error).message })
      }
    })()
  }

  const timer = setInterval(() => {
    sweepAutomation().catch((err: unknown) => {
      log.warn('automation.plugin.sweep_failed', { message: (err as Error)?.message })
    })
  }, 30_000)
  timer.unref?.()

  nitroApp.hooks.hook('close', () => {
    clearInterval(timer)
  })
})
