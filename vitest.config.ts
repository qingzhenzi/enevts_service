import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // E2E 会启动真实 Nitro 服务，串行执行避免端口/数据库竞争
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
})
