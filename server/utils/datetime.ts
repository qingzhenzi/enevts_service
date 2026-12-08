/** 数据库里的时间统一输出为 ISO 8601 字符串（UTC） */
export function toIso(value: Date | string | number | null | undefined) {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

const SHANGHAI_OFFSET_MS = 8 * 3_600_000

/** 东八区日期键 YYYY-MM-DD（上海无夏令时，固定偏移即可） */
export function shanghaiDayKey(date: Date) {
  return new Date(date.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10)
}

export function shanghaiDayStart(dayKey: string) {
  return new Date(`${dayKey}T00:00:00+08:00`)
}
