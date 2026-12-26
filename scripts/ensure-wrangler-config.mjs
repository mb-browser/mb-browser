#!/usr/bin/env node
/**
 * apps/api/wrangler.jsonc 被 git 忽略，仓库只跟踪 wrangler.jsonc.example。
 *
 *   node scripts/ensure-wrangler-config.mjs                  # 缺失时从 example 复制（本地开发 / CI 足够）
 *   node scripts/ensure-wrangler-config.mjs --require-remote # 远端操作前：必须存在且 database_id 不是占位符
 *
 * 由 apps/api 的 prepare（pnpm install）以及 deploy / migrate:remote 调用。不读写任何密钥。
 */
import { copyFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const apiDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'api')
const local = join(apiDir, 'wrangler.jsonc')
const example = join(apiDir, 'wrangler.jsonc.example')
const PLACEHOLDER = '00000000-0000-0000-0000-000000000000'
const requireRemote = process.argv.includes('--require-remote')

if (!existsSync(local)) {
  if (requireRemote) {
    console.error('[wrangler-config] apps/api/wrangler.jsonc is missing. Run `pnpm cf:bootstrap` (with CLOUDFLARE_ACCOUNT_ID set) to create it with the real D1 database_id.')
    process.exit(1)
  }
  copyFileSync(example, local)
  console.log('[wrangler-config] created apps/api/wrangler.jsonc from wrangler.jsonc.example (placeholder D1 id; fine for local dev).')
  process.exit(0)
}

if (requireRemote) {
  const text = readFileSync(local, 'utf8')
  if (text.includes(PLACEHOLDER)) {
    console.error('[wrangler-config] apps/api/wrangler.jsonc still has the placeholder D1 database_id. Run `pnpm cf:bootstrap` to fill in the real id before remote operations.')
    process.exit(1)
  }
  if (!process.env.CLOUDFLARE_ACCOUNT_ID?.trim() && !/"account_id"\s*:/.test(text)) {
    console.error('[wrangler-config] CLOUDFLARE_ACCOUNT_ID is not set. Export the account id that owns D1/R2 before remote operations.')
    process.exit(1)
  }
}
