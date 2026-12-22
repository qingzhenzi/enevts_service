import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Nuxt 的 ~~ 别名指向项目根目录（server/utils 里有引用，单测直接 import 需要）
  resolve: {
    alias: {
      '~~': fileURLToPath(new URL('.', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // E2E 会启动真实 Nitro 服务，串行执行避免端口/数据库竞争
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
})
