import type { UserProfilePatch } from '../utils/user'

export default defineEventHandler(async (event) => {
  const { user } = await requireUserSession(event)
  const body = await readBody<Record<string, unknown>>(event)

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw createError({ statusCode: 400, message: '请求体无效' })
  }

  const patch: UserProfilePatch = {}

  if ('username' in body) {
    if (typeof body.username !== 'string') {
      throw createError({ statusCode: 400, message: 'username 必须是字符串' })
    }

    const username = body.username.trim()
    if (!/^[\p{L}\p{N}_.-]{2,32}$/u.test(username)) {
      throw createError({ statusCode: 400, message: 'username 需为 2-32 位字母、数字、下划线、点或短横线' })
    }
    patch.username = username
  }

  if ('name' in body) {
    if (typeof body.name !== 'string') {
      throw createError({ statusCode: 400, message: '显示名字必须是字符串' })
    }

    const name = body.name.trim()
    if (name.length < 1 || name.length > 64) {
      throw createError({ statusCode: 400, message: '显示名字需为 1-64 个字符' })
    }
    if (/[\u0000-\u001f\u007f]/.test(name)) {
      throw createError({ statusCode: 400, message: '显示名字不能包含控制字符' })
    }
    patch.name = name
  }

  if ('locale' in body) {
    if (body.locale === null || body.locale === '') {
      patch.locale = null
    } else {
      const canonical = normalizeLocale(String(body.locale))
      if (!canonical) {
        throw createError({ statusCode: 400, message: 'locale 不是有效的 BCP-47 语言标签' })
      }
      patch.locale = canonical
    }
  }

  if ('timezone' in body) {
    if (body.timezone === null || body.timezone === '') {
      patch.timezone = null
    } else {
      const timezone = String(body.timezone)
      if (!isValidTimezone(timezone)) {
        throw createError({ statusCode: 400, message: 'timezone 不是有效的 IANA 时区' })
      }
      patch.timezone = timezone
    }
  }

  if ('phone' in body) {
    if (body.phone === null || body.phone === '') {
      patch.phone = null
    } else if (typeof body.phone === 'string') {
      const phone = body.phone.trim()
      if (phone.length > 32) {
        throw createError({ statusCode: 400, message: 'phone 长度不能超过 32 个字符' })
      }
      patch.phone = phone
    } else {
      throw createError({ statusCode: 400, message: 'phone 必须是字符串或 null' })
    }
  }

  if (Object.keys(patch).length === 0) {
    throw createError({ statusCode: 400, message: '没有可更新的字段' })
  }

  const updated = await updateUserProfile(user, patch)

  await replaceUserSession(event, {
    user: updated,
  })

  if (patch.locale !== undefined) {
    setI18nLocaleCookie(event, patch.locale)
  }

  event.context.audit = { meta: { fields: Object.keys(patch) } }

  return {
    user: updated
  }
})
