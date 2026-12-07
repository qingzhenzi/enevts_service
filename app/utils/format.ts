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
