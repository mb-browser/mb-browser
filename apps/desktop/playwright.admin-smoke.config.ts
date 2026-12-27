import { defineConfig, devices } from '@playwright/test'

// 不再内置真实部署地址，必须显式传入，例如
// ADMIN_URL=https://<your-worker>.workers.dev pnpm exec playwright test -c playwright.admin-smoke.config.ts
const ADMIN_URL = process.env.ADMIN_URL?.trim()
if (!ADMIN_URL)
  throw new Error('ADMIN_URL is required for the admin production smoke test (the server origin, e.g. https://<your-worker>.workers.dev; Admin is at /admin/)')

export default defineConfig({
  testDir: './e2e',
  testMatch: 'admin-prod-smoke.spec.ts',
  timeout: 90_000,
  retries: 1,
  use: {
    ...devices['Desktop Chrome'],
    baseURL: ADMIN_URL,
    trace: 'on-first-retry',
  },
})
