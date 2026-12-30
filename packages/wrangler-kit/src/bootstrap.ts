import { resolveCloudflareAccountId, runWrangler, whoami } from './wrangler.js'
import { parseD1DatabaseId, writeLocalDatabaseId } from './wrangler-config.js'

export interface BootstrapResult {
  authenticated: boolean
  whoami: string
  d1Created: boolean
  r2Created: boolean
  migrationsApplied: boolean
  messages: string[]
}

export const D1_DATABASE_NAME = 'mb-browser-db'
const R2_BUCKET_NAME = 'mb-browsers'
/**
 * 为 mb-browser API 初始化 Cloudflare 资源。
 * 认证后创建 D1 数据库、R2 桶并应用迁移。
 */
export async function bootstrap(apiCwd: string): Promise<BootstrapResult> {
  const messages: string[] = []
  const accountId = resolveCloudflareAccountId()
  let authenticated = false
  let whoamiOutput = ''
  messages.push(`Using Cloudflare account: ${accountId}`)

  try {
    const result = await whoami(apiCwd)
    whoamiOutput = result.stdout
    authenticated = true
    messages.push(`Authenticated: ${whoamiOutput}`)
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    messages.push(`Not authenticated — run \`wrangler login\` first. (${message})`)
    return {
      authenticated: false,
      whoami: whoamiOutput,
      d1Created: false,
      r2Created: false,
      migrationsApplied: false,
      messages,
    }
  }

  let d1Created = false
  let r2Created = false
  let migrationsApplied = false

  try {
    await runWrangler(['d1', 'create', D1_DATABASE_NAME], apiCwd)
    d1Created = true
    messages.push(`D1 database "${D1_DATABASE_NAME}" created (or already exists).`)
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    messages.push(`D1 create skipped/failed: ${message}`)
  }

  // 真实 database_id 只写入被 git 忽略的本地 wrangler.jsonc
  try {
    const { stdout } = await runWrangler(['d1', 'list', '--json'], apiCwd)
    const databaseId = parseD1DatabaseId(stdout, D1_DATABASE_NAME)
    if (!databaseId) {
      messages.push(`Could not find D1 "${D1_DATABASE_NAME}" in \`wrangler d1 list\`; set database_id in apps/api/wrangler.jsonc manually.`)
    }
    else {
      const written = writeLocalDatabaseId(apiCwd, databaseId)
      if (written.status === 'conflict')
        messages.push(`apps/api/wrangler.jsonc already points at D1 ${written.existing}; not overwriting with ${databaseId}. Fix it manually if that is wrong.`)
      else
        messages.push(`apps/api/wrangler.jsonc database_id ${written.status} (git-ignored).`)
    }
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    messages.push(`Writing D1 database_id skipped/failed: ${message}`)
  }

  try {
    await runWrangler(['r2', 'bucket', 'create', R2_BUCKET_NAME], apiCwd)
    r2Created = true
    messages.push(`R2 bucket "${R2_BUCKET_NAME}" created (or already exists).`)
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    messages.push(`R2 create skipped/failed: ${message}`)
  }

  try {
    await runWrangler(['d1', 'migrations', 'apply', 'mb-browser-db', '--local'], apiCwd)
    migrationsApplied = true
    messages.push('Local D1 migrations applied.')
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    messages.push(`Local migrations skipped/failed: ${message}`)
  }

  return {
    authenticated,
    whoami: whoamiOutput,
    d1Created,
    r2Created,
    migrationsApplied,
    messages,
  }
}
