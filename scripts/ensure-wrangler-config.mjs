#!/usr/bin/env node
/**
 * apps/api/wrangler.jsonc 被 git 忽略，仓库只跟踪 wrangler.jsonc.example。
 *
 *   node scripts/ensure-wrangler-config.mjs                  # 缺失时从 example 复制（本地开发 / CI 足够）
 *   node scripts/ensure-wrangler-config.mjs --require-remote # 远端操作前：必须存在且 database_id 不是占位符
 *
 * 由 apps/api 的 prepare（pnpm install）以及 deploy / migrate:remote 调用。不读写任何密钥。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const apiDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'api')
const local = join(apiDir, 'wrangler.jsonc')
const example = join(apiDir, 'wrangler.jsonc.example')
const PLACEHOLDER = '00000000-0000-0000-0000-000000000000'
const requireRemote = process.argv.includes('--require-remote')
// Worker 静态资源目录（同源托管 Admin，挂在 /admin/）：由 scripts/build-admin.mjs 生成。
// wrangler 要求目录存在，本地开发 / dry-run 时先建一个空目录占位。
const ASSETS_DIR = '../admin/dist-mounted'
mkdirSync(join(apiDir, ASSETS_DIR), { recursive: true })

if (!existsSync(local)) {
  if (requireRemote) {
    console.error('[wrangler-config] apps/api/wrangler.jsonc is missing. Run `pnpm cf:bootstrap` (with CLOUDFLARE_ACCOUNT_ID set) to create it with the real D1 database_id.')
    process.exit(1)
  }
  copyFileSync(example, local)
  console.log('[wrangler-config] created apps/api/wrangler.jsonc from wrangler.jsonc.example (placeholder D1 id; fine for local dev).')
  process.exit(0)
}

// ADR-025：Worker 入口从 src/index.ts 改为 src/worker.ts（index.ts 拆成 app.ts + worker.ts）。
// wrangler.jsonc 不进仓库，旧部署的本地副本需要就地改写，否则 wrangler 找不到入口。
{
  const text = readFileSync(local, 'utf8')
  const mainPattern = /("main"\s*:\s*)"src\/index\.ts"/
  if (mainPattern.test(text)) {
    writeFileSync(local, text.replace(mainPattern, '$1"src/worker.ts"'))
    console.log('[wrangler-config] apps/api/wrangler.jsonc: main src/index.ts → src/worker.ts (ADR-025 entry split).')
  }
  // Admin 改由 Worker 静态资源托管（不再有 Pages）；旧的本地副本补上 assets 配置
  const withMain = readFileSync(local, 'utf8')
  if (!/"assets"\s*:/.test(withMain)) {
    writeFileSync(local, withMain.replace(/("main"\s*:\s*"[^"]+",)/, `$1\n  "assets": { "directory": "${ASSETS_DIR}" },`))
    console.log('[wrangler-config] apps/api/wrangler.jsonc: added assets (Admin served by the Worker at /admin/).')
  }
  const main = readFileSync(local, 'utf8').match(/"main"\s*:\s*"([^"]+)"/)?.[1]
  if (main && !existsSync(join(apiDir, main))) {
    console.error(`[wrangler-config] apps/api/wrangler.jsonc: main "${main}" does not exist; the Worker entry is src/worker.ts.`)
    process.exit(1)
  }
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
