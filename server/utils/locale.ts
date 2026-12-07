import { DEFAULT_LOCALE, SUPPORTED_LOCALES, type SupportedLocale } from '../../shared/i18n'

/**
 * 从 Accept-Language / BCP-47 输入中提取规范语言标签。
 * 例如 "zh-CN,zh;q=0.9,en;q=0.8" -> "zh-CN"
 */
export function normalizeLocale(input?: string | null): string | undefined {
  if (!input) return undefined

  const tag = input.split(',')[0]?.split(';')[0]?.trim()
  if (!tag || tag === '*') return undefined

  try {
    return Intl.getCanonicalLocales(tag)[0]
  } catch {
    return undefined
  }
}

/**
 * 将任意语言标签映射到应用支持的语言。
 */
export function resolveSupportedLocale(input?: string | null): SupportedLocale {
  const canonical = normalizeLocale(input)
  if (!canonical) return DEFAULT_LOCALE

  const primary = canonical.split('-')[0]!.toLowerCase()
  return SUPPORTED_LOCALES.find(locale => locale === canonical || locale === primary) ?? DEFAULT_LOCALE
}

/**
 * 校验 IANA 时区，例如 "Asia/Shanghai"。
 */
export function isValidTimezone(input?: string | null): input is string {
  if (!input) return false

  try {
    new Intl.DateTimeFormat('en-US', { timeZone: input })
    return true
  } catch {
    return false
  }
}
