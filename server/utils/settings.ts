import { eq } from 'drizzle-orm'
import {
  ATTENDANCE_SLOTS,
  normalizeAttendanceSlots,
  type AttendanceSlotDefinition,
} from '../../shared/attendance'
import { normalizeTerminalBrandExtra } from '../../shared/terminal'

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
  /** 1:N 人脸识别总开关（网页设置覆盖 FACE_IDENTIFY_ENABLED 默认值） */
  faceIdentifyEnabled: boolean
  /** 1:N 允许检索的分组白名单；空数组表示所有分组 */
  faceIdentifyGroups: string[]
  /** 考勤表时段（上午/中午/下午可自定义） */
  attendanceSlots: AttendanceSlotDefinition[]
  /** 是否支持离场/签退；false 时界面按“仅签到”显示，不判断在场/未签退 */
  attendanceExitEnabled: boolean
  /** 站点附加标识（终端固定显示 Powered by QEStudio 前缀，再把这里的内容追加在后面） */
  terminalBrand: string
}

const KEYS: Record<keyof AppSettings, string> = {
  allowedEmailDomains: 'auth.allowedEmailDomains',
  autoProvision: 'auth.autoProvision',
  heartbeatIntervalSecDefault: 'device.heartbeatIntervalSecDefault',
  eventMaxFutureSec: 'device.eventMaxFutureSec',
  eventMaxAgeDays: 'device.eventMaxAgeDays',
  faceIdentifyEnabled: 'face.identifyEnabled',
  faceIdentifyGroups: 'face.identifyGroups',
  attendanceSlots: 'attendance.slots',
  attendanceExitEnabled: 'attendance.exitEnabled',
  terminalBrand: 'site.terminalBrand',
}

const CACHE_TTL_MS = 10_000
let cache: { at: number, value: AppSettings } | null = null

function parseDomains(value?: string | null) {
  return (value ?? '')
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean)
}

const FACE_GROUP_RE = /^[A-Za-z0-9_.:-]{1,64}$/

/** 1:N 白名单规范化：去空、去重、按输入顺序；非法分组直接丢弃 */
export function normalizeFaceIdentifyGroups(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const result: string[] = []
  for (const value of values) {
    if (typeof value !== 'string') continue
    const group = value.trim()
    if (!group || !FACE_GROUP_RE.test(group) || result.includes(group)) continue
    result.push(group)
  }
  return result
}

export function defaultAppSettings(): AppSettings {
  return {
    allowedEmailDomains: parseDomains(process.env.ALLOWED_EMAIL_DOMAINS),
    autoProvision: process.env.AUTH_AUTO_PROVISION !== 'false',
    heartbeatIntervalSecDefault: 60,
    eventMaxFutureSec: Number(process.env.DEVICE_EVENT_MAX_FUTURE_SEC) || 300,
    eventMaxAgeDays: Number(process.env.DEVICE_EVENT_MAX_AGE_DAYS) || 30,
    faceIdentifyEnabled: String(process.env.FACE_IDENTIFY_ENABLED ?? '').toLowerCase() === 'true',
    faceIdentifyGroups: normalizeFaceIdentifyGroups(
      (process.env.FACE_IDENTIFY_GROUPS ?? '').split(',').map(item => item.trim()),
    ),
    attendanceSlots: ATTENDANCE_SLOTS.map(slot => ({ ...slot })),
    attendanceExitEnabled: String(process.env.ATTENDANCE_EXIT_ENABLED ?? '').toLowerCase() !== 'false',
    terminalBrand: normalizeTerminalBrandExtra(process.env.TERMINAL_BRAND),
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
    return
  }
  if (key === KEYS.faceIdentifyEnabled) {
    if (typeof value === 'boolean') settings.faceIdentifyEnabled = value
    return
  }
  if (key === KEYS.faceIdentifyGroups) {
    if (Array.isArray(value)) settings.faceIdentifyGroups = normalizeFaceIdentifyGroups(value)
    return
  }
  if (key === KEYS.attendanceSlots) {
    const normalized = normalizeAttendanceSlots(value)
    if (normalized) settings.attendanceSlots = normalized
    return
  }
  if (key === KEYS.attendanceExitEnabled) {
    if (typeof value === 'boolean') settings.attendanceExitEnabled = value
    return
  }
  if (key === KEYS.terminalBrand) {
    if (typeof value === 'string') settings.terminalBrand = normalizeTerminalBrandExtra(value)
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
