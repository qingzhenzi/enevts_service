import { DEFAULT_LOCALE, I18N_LOCALE_COOKIE, LOCALES } from './shared/i18n'

// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  // 纯客户端渲染（SPA）：页面由浏览器渲染，Nitro 仍负责 /api、/health 和 WebSocket。
  ssr: false,
  modules: ['@element-plus/nuxt', 'nuxt-auth-utils', '@nuxtjs/i18n'],

  elementPlus: {
    defaultLocale: 'zh-cn',
    importStyle: 'css',
  },
  compatibilityDate: '2025-07-15',
  // 生产不打包 Nuxt DevTools；发布镜像只运行编译/压缩后的输出。
  devtools: { enabled: false },
  sourcemap: false,
  css: ['~/assets/css/main.css'],

  // 设备下行 WebSocket（设计 §7.3）：仅 Node preset 生效，serverless 不可用
  nitro: {
    minify: true,
    sourceMap: false,
    experimental: {
      websocket: true,
    },
  },

  // SPA 外壳不能长期缓存，否则发布后浏览器会继续使用旧页面和旧 chunk。
  routeRules: {
    '/_nuxt/**': { headers: { 'cache-control': 'public, max-age=31536000, immutable' } },
    '/face-client/**': { headers: { 'cache-control': 'public, max-age=86400, stale-while-revalidate=604800' } },
    '/**': { headers: { 'cache-control': 'no-cache' } },
  },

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
