import { eq } from 'drizzle-orm'

export interface AppSettings {
  /** 允许登录的邮箱域名；空数组表示不限制 */
  allowedEmailDomains: string[]
  /** 首次登录是否自动建号；false 时只有库里已有用户能登录 */
  autoProvision: boolean
  /** 新设备的默认心跳间隔 */
  heartbeatIntervalSecDefault: number
  /** occurredAt 允许超前服务器的秒数 */
  eventMaxFutureSec: number
  /** 允许补录的最大天数 */
  eventMaxAgeDays: number
}

const KEYS: Record<keyof AppSettings, string> = {
  allowedEmailDomains: 'auth.allowedEmailDomains',
  autoProvision: 'auth.autoProvision',
  heartbeatIntervalSecDefault: 'device.heartbeatIntervalSecDefault',
  eventMaxFutureSec: 'device.eventMaxFutureSec',
  eventMaxAgeDays: 'device.eventMaxAgeDays',
}

const CACHE_TTL_MS = 10_000
let cache: { at: number, value: AppSettings } | null = null

function parseDomains(value?: string | null) {
  return (value ?? '')
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean)
}

export function defaultAppSettings(): AppSettings {
  return {
    allowedEmailDomains: parseDomains(process.env.ALLOWED_EMAIL_DOMAINS),
    autoProvision: process.env.AUTH_AUTO_PROVISION !== 'false',
    heartbeatIntervalSecDefault: 60,
    eventMaxFutureSec: Number(process.env.DEVICE_EVENT_MAX_FUTURE_SEC) || 300,
    eventMaxAgeDays: Number(process.env.DEVICE_EVENT_MAX_AGE_DAYS) || 30,
  }
}

function applyValue(settings: AppSettings, key: string, value: unknown) {
  if (key === KEYS.allowedEmailDomains) {
    if (Array.isArray(value)) {
      settings.allowedEmailDomains = value
        .filter((item): item is string => typeof item === 'string')
        .map(item => item.trim().toLowerCase())
        .filter(Boolean)
    }
    return
  }
  if (key === KEYS.autoProvision) {
    if (typeof value === 'boolean') settings.autoProvision = value
    return
  }
  if (key === KEYS.heartbeatIntervalSecDefault) {
    const parsed = Number(value)
    if (Number.isInteger(parsed) && parsed >= 5 && parsed <= 86_400) settings.heartbeatIntervalSecDefault = parsed
    return
  }
  if (key === KEYS.eventMaxFutureSec) {
    const parsed = Number(value)
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 86_400) settings.eventMaxFutureSec = parsed
    return
  }
  if (key === KEYS.eventMaxAgeDays) {
    const parsed = Number(value)
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 3650) settings.eventMaxAgeDays = parsed
  }
}

/** 数据库覆盖环境变量默认值；10 秒缓存，更新时立即失效 */
export async function getAppSettings(force = false): Promise<AppSettings> {
  if (!force && cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value

  const settings = defaultAppSettings()
  const rows = await db.select().from(tables.appSettings)

  for (const row of rows) {
    applyValue(settings, row.key, row.value)
  }

  cache = { at: Date.now(), value: settings }
  return settings
}

export function invalidateAppSettingsCache() {
  cache = null
}

export async function updateAppSettings(patch: Partial<AppSettings>, updatedBy?: number) {
  const now = new Date()

  for (const [field, value] of Object.entries(patch) as [keyof AppSettings, unknown][]) {
    const key = KEYS[field]
    if (!key) continue

    await db
      .insert(tables.appSettings)
      .values({ key, value, updatedAt: now, updatedBy: updatedBy ?? null })
      .onConflictDoUpdate({
        target: tables.appSettings.key,
        set: { value, updatedAt: now, updatedBy: updatedBy ?? null },
      })
  }

  invalidateAppSettingsCache()
  return getAppSettings(true)
}

export function isEmailDomainAllowed(email: string, domains: string[]) {
  if (!domains.length) return true

  const at = email.lastIndexOf('@')
  if (at === -1) return false

  const domain = email.slice(at + 1).trim().toLowerCase()
  if (!domain) return false

  return domains.some(allowed => domain === allowed || domain.endsWith(`.${allowed}`))
}
