import { diffAgainstExample, parseJsonc, readApiWranglerConfig, readLocalDatabaseId, staleAdminOrigin } from './wrangler-config.js'
import { MissingAccountIdError, resolveCloudflareAccountId, runWrangler, whoami } from './wrangler.js'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 本地（被忽略的）wrangler.jsonc 若仍 pin 了 account_id，用于漂移检查。 */
function configuredAccountId(apiCwd: string): string | null {
  const local = readApiWranglerConfig(apiCwd)
  if (local?.source !== 'local')
    return null
  const id = local.config.account_id
  return typeof id === 'string' && /^[0-9a-f]{32}$/.test(id) ? id : null
}

export interface DeployCheckResult {
  ok: boolean
  messages: string[]
}

export async function deployCheck(apiCwd: string): Promise<DeployCheckResult> {
  const messages: string[] = []
  let ok = true

  // 账户 ID 只来自环境变量
  let accountId: string | null = null
  try {
    accountId = resolveCloudflareAccountId()
    messages.push(`Target Cloudflare account: ${accountId}`)
  }
  catch (err) {
    if (!(err instanceof MissingAccountIdError))
      throw err
    ok = false
    messages.push(`✗ ${err.message}`)
  }
  messages.push('')

  // 本地 wrangler.jsonc 被 git 忽略，必须存在、带真实 database_id，且与 example 一致
  const dbState = readLocalDatabaseId(apiCwd)
  if (dbState.state === 'missing') {
    ok = false
    messages.push('✗ apps/api/wrangler.jsonc missing — run `pnpm cf:bootstrap` (or `pnpm install` for local dev)')
  }
  else if (dbState.state === 'placeholder') {
    ok = false
    messages.push('✗ apps/api/wrangler.jsonc has the placeholder D1 database_id — run `pnpm cf:bootstrap`')
  }
  else {
    messages.push(`✓ D1 database_id configured (${dbState.databaseId})`)
    const examplePath = join(apiCwd, 'wrangler.jsonc.example')
    const localConfig = parseJsonc(readFileSync(join(apiCwd, 'wrangler.jsonc'), 'utf8')) as Record<string, unknown>
    const pagesOrigin = staleAdminOrigin(localConfig)
    if (pagesOrigin) {
      ok = false
      messages.push(`✗ vars.ADMIN_ORIGIN still points to Cloudflare Pages (${pagesOrigin}) — Admin is now served by the Worker at /admin/; set it to the Worker's own origin (docs/upgrade.md)`)
    }
    if (existsSync(examplePath)) {
      const drift = diffAgainstExample(
        localConfig,
        parseJsonc(readFileSync(examplePath, 'utf8')),
      )
      if (drift.length > 0) {
        ok = false
        messages.push(`✗ apps/api/wrangler.jsonc differs from wrangler.jsonc.example in: ${drift.join(', ')} — update the local file`)
      }
      else {
        messages.push('✓ wrangler.jsonc matches wrangler.jsonc.example (except identifiers)')
      }
    }
  }

  try {
    const result = await whoami(apiCwd)
    const output = `${result.stdout}\n${result.stderr}`.trim()
    if (output.toLowerCase().includes('not authenticated')) {
      ok = false
      messages.push('✗ Wrangler not authenticated — run `wrangler login`')
    }
    else {
      messages.push(`✓ Wrangler authenticated`)
    }
  }
  catch (err) {
    ok = false
    const message = err instanceof Error ? err.message : String(err)
    messages.push(`✗ Wrangler not authenticated — run \`wrangler login\` (${message})`)
  }

  // 仅仅"已登录"不够：OAuth 会话可能属于另一个账号，部署会 7403。
  const configured = configuredAccountId(apiCwd)
  if (configured) {
    messages.push(`Configured account (local wrangler.jsonc): ${configured}`)
    if (accountId && configured !== accountId) {
      ok = false
      messages.push(
        `✗ Account drift: local wrangler.jsonc pins ${configured} but CLOUDFLARE_ACCOUNT_ID is ${accountId}`,
      )
    }
  }
  const probeAccount = configured ?? accountId
  if (probeAccount) {
    try {
      await runWrangler(['d1', 'list'], apiCwd, probeAccount)
      messages.push(`✓ Account access (${probeAccount})`)
    }
    catch (err) {
      ok = false
      const message = err instanceof Error ? err.message.split('\n')[0] : String(err)
      messages.push(
        `✗ No access to account ${probeAccount} — log in / provide a token for the account that owns D1/R2 (${message})`,
      )
    }
  }

  messages.push('')
  messages.push('Before production deploy:')
  messages.push('  0. export CLOUDFLARE_ACCOUNT_ID=<account id>')
  messages.push('  1. pnpm cf:bootstrap (first time; writes the D1 database_id into the git-ignored apps/api/wrangler.jsonc)')
  messages.push('  2. pnpm migrate:remote')
  messages.push('  3. pnpm deploy:api  (builds Admin into the Worker assets; wrangler.jsonc must NOT list JWT/CONFIG in vars)')
  messages.push('  4. pnpm cf:put-secrets  (CONFIG_ENCRYPTION_KEY from env or stdin; JWT_SECRET auto-generated)')
  messages.push('  5. Open https://<your-worker>/admin/ → Setup + Object storage')

  messages.push('')
  messages.push('See docs/deployment.md for details.')

  return { ok, messages }
}
