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

export function apiErrorMessage(error: unknown, fallback = '请求失败') {
  const err = error as any
  return err?.data?.message || err?.message || fallback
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
