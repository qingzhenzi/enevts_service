import { DEFAULT_LOCALE, I18N_LOCALE_COOKIE, LOCALES } from './shared/i18n'

// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  modules: ['nuxt-auth-utils', '@nuxtjs/i18n'],
  compatibilityDate: '2025-07-15',
  devtools: { enabled: true },
  css: ['~/assets/css/main.css'],

  app: {
    head: {
      title: 'Enevts',
      htmlAttrs: { lang: 'zh-CN' },
    },
  },

  i18n: {
    defaultLocale: DEFAULT_LOCALE,
    strategy: 'no_prefix',
    locales: [...LOCALES],
    detectBrowserLanguage: {
      useCookie: true,
      cookieKey: I18N_LOCALE_COOKIE,
      redirectOn: 'root',
    },
    experimental: {
      localeDetector: 'localeDetector.ts',
    },
  },
})
