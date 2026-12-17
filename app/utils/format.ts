const dateTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

/** 统一按东八区展示，避免服务端/浏览器时区不同导致 hydration 不一致 */
export function formatDateTime(value?: string | null) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return dateTimeFormatter.format(date)
}

/**
 * 只透出短文本错误，避免把代理/框架返回的 HTML、堆栈或内部实现细节直接展示给用户。
 */
export function userFacingMessage(value: unknown, fallback = '') {
  if (typeof value !== 'string') return fallback
  const text = value.trim()
  if (!text || text.length > 240) return fallback
  if (/[\r\n]/.test(text)) return fallback
  if (/<\/?[a-z][^>]*>/i.test(text) || /<!doctype/i.test(text)) return fallback
  if (/^[\[{]/.test(text) && /[}\]]$/.test(text)) return fallback
  if (/^(?:HTTP\/\d\.\d|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)$/i.test(text)) {
    return fallback
  }
  if (/(traceback|stack trace|node_modules|sqlite_|ECONN|ETIMEDOUT|ENOTFOUND|SyntaxError|TypeError|ReferenceError|Cannot read properties|Cannot find module|ENOENT|EACCES|\bat .+:\d+:\d+)/i.test(text)) {
    return fallback
  }
  return text
}

export function apiErrorMessage(error: unknown, fallback = '请求失败') {
  const err = error as any
  const message = userFacingMessage(err?.data?.message, '') || userFacingMessage(err?.message, '') || fallback
  const headerTraceId = err?.response?.headers?.get?.('x-request-id')
    || err?.headers?.get?.('x-request-id')
  const bodyTraceId = err?.data?.traceId ?? err?.data?.data?.traceId
  const traceId = [headerTraceId, bodyTraceId]
    .map(value => typeof value === 'string' ? value.trim() : '')
    .find(value => /^[A-Za-z0-9._-]{8,64}$/.test(value))
  return traceId && !message.includes(traceId) ? `${message}（traceId: ${traceId}）` : message
}

/** 秒数转可读时长，用于在线历史汇总 */
export function formatDuration(seconds?: number | null) {
  const total = Math.max(0, Math.floor(seconds ?? 0))
  if (total < 60) return `${total} 秒`

  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${minutes} 分钟`

  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  if (hours < 24) return restMinutes ? `${hours} 小时 ${restMinutes} 分` : `${hours} 小时`

  const days = Math.floor(hours / 24)
  const restHours = hours % 24
  return restHours ? `${days} 天 ${restHours} 小时` : `${days} 天`
}
