import type { H3Event } from 'h3'

/** 统一的分页参数解析：limit 默认 50，上限 200 */
export function parsePagination(event: H3Event, defaultLimit = 50, maxLimit = 200) {
  const query = getQuery(event)
  const rawLimit = Number(query.limit)
  const rawOffset = Number(query.offset)

  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(Math.floor(rawLimit), maxLimit)
    : defaultLimit
  const offset = Number.isFinite(rawOffset) && rawOffset > 0
    ? Math.floor(rawOffset)
    : 0

  return { limit, offset }
}

/** 路径参数里的正整数 id */
export function requireIntParam(event: H3Event, name: string) {
  const value = Number(getRouterParam(event, name))
  if (!Number.isInteger(value) || value <= 0) {
    throw createError({ statusCode: 400, message: `路径参数 ${name} 无效` })
  }
  return value
}

/** 请求体必须是一个普通对象 */
export async function readObjectBody<T = Record<string, unknown>>(event: H3Event): Promise<T> {
  const body = await readBody<unknown>(event)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw createError({ statusCode: 400, message: '请求体必须是 JSON 对象' })
  }
  return body as T
}

/** 解析客户端传来的时间点；必须带时区（Z 或 ±HH:MM），避免被服务端本地时区悄悄解释 */
export function parseUtcDate(value: unknown, field: string): Date {
  if (typeof value !== 'string' || !/T.*(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) {
    throw createError({
      statusCode: 400,
      message: `${field} 必须是带时区的 ISO 8601 时间，如 2026-12-07T10:00:00Z`,
    })
  }

  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw createError({ statusCode: 400, message: `${field} 不是有效时间` })
  }
  return date
}
