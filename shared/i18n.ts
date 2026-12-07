export const LOCALES = [
  { code: 'en', name: 'English', file: 'en.json' },
  { code: 'zh', name: '中文', file: 'zh.json' },
] as const

export type SupportedLocale = (typeof LOCALES)[number]['code']

export const SUPPORTED_LOCALES = LOCALES.map(locale => locale.code) as SupportedLocale[]

export const DEFAULT_LOCALE: SupportedLocale = LOCALES[0].code

export const I18N_LOCALE_COOKIE = 'i18n_locale'

export const LOCALE_COOKIE_MAX_AGE = 60 * 60 * 24 * 365
