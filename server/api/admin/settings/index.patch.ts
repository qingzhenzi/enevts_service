import { validateAttendanceSlots } from '~~/shared/attendance'
import { normalizeTerminalBrandExtra } from '~~/shared/terminal'

const DOMAIN_RE = /^[a-z0-9.-]+\.[a-z]{2,}$/i

export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const body = await readObjectBody(event)

  const patch: Partial<AppSettings> = {}

  if ('allowedEmailDomains' in body) {
    if (!Array.isArray(body.allowedEmailDomains)) {
      throw createError({ statusCode: 400, message: 'allowedEmailDomains 必须是字符串数组' })
    }
    if (body.allowedEmailDomains.length > 50) {
      throw createError({ statusCode: 400, message: 'allowedEmailDomains 最多 50 个域名' })
    }

    const domains: string[] = []
    for (const item of body.allowedEmailDomains) {
      if (typeof item !== 'string') {
        throw createError({ statusCode: 400, message: 'allowedEmailDomains 必须是字符串数组' })
      }
      const domain = item.trim().toLowerCase()
      if (!DOMAIN_RE.test(domain)) {
        throw createError({ statusCode: 400, message: `allowedEmailDomains 包含无效域名: ${item}` })
      }
      if (!domains.includes(domain)) domains.push(domain)
    }
    patch.allowedEmailDomains = domains
  }

  if ('autoProvision' in body) {
    if (typeof body.autoProvision !== 'boolean') {
      throw createError({ statusCode: 400, message: 'autoProvision 必须是布尔值' })
    }
    patch.autoProvision = body.autoProvision
  }

  if ('heartbeatIntervalSecDefault' in body) {
    const value = body.heartbeatIntervalSecDefault
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 5 || value > 86_400) {
      throw createError({ statusCode: 400, message: 'heartbeatIntervalSecDefault 需为 5-86400 的整数' })
    }
    patch.heartbeatIntervalSecDefault = value
  }

  if ('eventMaxFutureSec' in body) {
    const value = body.eventMaxFutureSec
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 86_400) {
      throw createError({ statusCode: 400, message: 'eventMaxFutureSec 需为 0-86400 的整数' })
    }
    patch.eventMaxFutureSec = value
  }

  if ('eventMaxAgeDays' in body) {
    const value = body.eventMaxAgeDays
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 3650) {
      throw createError({ statusCode: 400, message: 'eventMaxAgeDays 需为 1-3650 的整数' })
    }
    patch.eventMaxAgeDays = value
  }

  if ('attendanceSlots' in body) {
    const result = validateAttendanceSlots(body.attendanceSlots)
    if (!result.ok) {
      throw createError({ statusCode: 400, message: result.error })
    }
    patch.attendanceSlots = result.slots
  }

  if ('attendanceExitEnabled' in body) {
    if (typeof body.attendanceExitEnabled !== 'boolean') {
      throw createError({ statusCode: 400, message: 'attendanceExitEnabled 必须是布尔值' })
    }
    patch.attendanceExitEnabled = body.attendanceExitEnabled
  }

  if ('terminalBrand' in body) {
    if (typeof body.terminalBrand !== 'string') {
      throw createError({ statusCode: 400, message: 'terminalBrand 必须是字符串' })
    }
    const brand = normalizeTerminalBrandExtra(body.terminalBrand)
    if (brand.length > 120) {
      throw createError({ statusCode: 400, message: 'terminalBrand 不能超过 120 个字符' })
    }
    patch.terminalBrand = brand
  }

  if (Object.keys(patch).length === 0) {
    throw createError({ statusCode: 400, message: '没有可更新的字段' })
  }

  const settings = await updateAppSettings(patch, admin.dbId)
  log.info('admin.settings.updated', { by: admin.dbId, fields: Object.keys(patch) })

  event.context.audit = { meta: { fields: Object.keys(patch) } }

  return { settings }
})
