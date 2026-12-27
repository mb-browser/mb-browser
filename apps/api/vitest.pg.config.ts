import { defineConfig, mergeConfig } from 'vitest/config'
import base from './vitest.config.js'

// ADR-025：同一套 API 测试在 PostgreSQL（PGlite）上再跑一遍；src/test/sqlite-d1.ts 按 MB_TEST_DB 选库
export default mergeConfig(base, defineConfig({
  test: {
    env: { MB_TEST_DB: 'pg' },
  },
}))
