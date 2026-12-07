/** 数据库里的时间统一输出为 ISO 8601 字符串（UTC） */
export function toIso(value: Date | string | number | null | undefined) {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}
