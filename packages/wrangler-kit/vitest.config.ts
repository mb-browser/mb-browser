import { defineConfig } from 'vitest/config'

/** wrangler-kit 只测纯函数（不调用 wrangler / 网络）。 */
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
  },
})
