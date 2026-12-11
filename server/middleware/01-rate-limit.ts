/**
 * 全 API 的 per-IP 兜底限流（设备接口和登录接口各自已有更细的桶，跳过）。
 *
 * 默认 300 次/分钟/来源 IP：后台页面即使轮询也有余量，扫描器却会被压住。
 * 可用 API_RATE_LIMIT_PER_MIN 调整；多实例部署时每实例各算一份。
 */
const LIMIT_PER_MIN = Number(process.env.API_RATE_LIMIT_PER_MIN) || 300

const SKIP_PREFIXES = ['/api/device/', '/api/auth/']

export default defineEventHandler((event) => {
  const path = event.path
  if (!path.startsWith('/api/')) return
  if (SKIP_PREFIXES.some(prefix => path.startsWith(prefix))) return

  const ip = String(event.context.clientIp ?? 'unknown')

  enforceRateLimit(event, {
    key: `api:ip:${ip}`,
    capacity: LIMIT_PER_MIN,
    refillPerSec: LIMIT_PER_MIN / 60,
  })
})
