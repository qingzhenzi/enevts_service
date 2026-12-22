import { collectResourceSample, pruneStats, sampleControlPerSecond } from '../utils/stats'

/**
 * 资源采样插件：控制面进程每秒采样一次累积进窗口，每 30 秒聚合平均 + 峰值落库一行
 * （人脸/引擎侧由 face-service 内部每秒采样、/health 返回 30 秒窗口汇总）。
 * 采样失败只记日志，不影响服务运行；重复注册有全局闸门防 HMR/重启叠加。
 */
export default defineNitroPlugin(() => {
  const gate = globalThis as any
  if (gate.__resourceSamplerStarted) return
  gate.__resourceSamplerStarted = true

  const perSecond = setInterval(() => {
    try {
      sampleControlPerSecond()
    } catch {}
  }, 1_000)
  perSecond.unref?.()

  const tick = () => {
    void collectResourceSample().catch(() => {})
  }
  const first = setTimeout(tick, 3_000)
  first.unref?.()
  const timer = setInterval(tick, 30_000)
  timer.unref?.()

  // 过期统计清理：启动后 10 秒先跑一次，之后每 24 小时一次（保留 90 天）
  const prune = () => { void pruneStats().catch(() => {}) }
  const pruneFirst = setTimeout(prune, 10_000)
  pruneFirst.unref?.()
  const pruneTimer = setInterval(prune, 24 * 60 * 60_000)
  pruneTimer.unref?.()
})
