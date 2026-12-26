import { randomBytes } from 'node:crypto'
import { defaultSecretCommandDeps, type SecretCommandDeps } from './secret-io.js'
import { CORE_SECRET_NAMES, planCoreSecrets } from './secret-plan.js'
import { readApiWranglerConfig } from './wrangler-config.js'

export interface PutSecretsOptions {
  /**
   * CONFIG_ENCRYPTION_KEY 只从环境变量或 stdin 读（不走 argv）。
   * 返回空串表示未提供；只在远端缺失或要轮换时才会被调用。
   */
  readConfigEncryptionKey: () => Promise<string>
  /** 首个管理员口令；从环境变量 INITIAL_ADMIN_PASSWORD 读取（不走 argv，避免进 shell 历史）。 */
  initialAdminPassword?: string
  /** Admin 同源代理与 Worker 共享的 secret；从环境变量 PROXY_SHARED_SECRET 读取，Pages 侧由 deploy-admin 上传同一个值。 */
  proxySharedSecret?: string
  rotate?: string[]
  yes?: boolean
}

export interface PutSecretsResult {
  ok: boolean
  messages: string[]
}

function generateSecret(): string {
  return randomBytes(32).toString('base64url')
}

function readWranglerVarKeys(apiCwd: string): string[] {
  try {
    const vars = readApiWranglerConfig(apiCwd)?.config.vars
    return vars && typeof vars === 'object' ? Object.keys(vars) : []
  }
  catch {
    return []
  }
}

function conflictingWranglerVars(apiCwd: string): string[] {
  const varKeys = readWranglerVarKeys(apiCwd)
  return CORE_SECRET_NAMES.filter(key => varKeys.includes(key))
}

function formatSecretPutError(key: string, err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  if (message.includes('already in use') || message.includes('10053')) {
    return [
      `${key} upload failed: binding name already in use as a plain env var on the remote Worker.`,
      `Fix: remove ${key} from apps/api/wrangler.jsonc "vars" (if present), run pnpm deploy:api, then retry pnpm cf:put-secrets.`,
    ].join('\n  ')
  }
  return `${key} upload failed: ${message}`
}

/**
 * 上传生产 Worker 密钥。
 * 远端已存在的 secret 默认跳过——重跑不再生成新 JWT_SECRET 让全体掉线；
 * `--rotate <NAME>` 才覆盖，覆盖 CONFIG_ENCRYPTION_KEY 需确认或 `--yes`。
 * JWT_SECRET 自动生成且不落盘（轮换只会让用户重新登录，无需备份）。
 */
export async function putSecrets(
  apiCwd: string,
  options: PutSecretsOptions,
  deps: SecretCommandDeps = defaultSecretCommandDeps,
): Promise<PutSecretsResult> {
  const messages: string[] = []
  const rotate = options.rotate ?? []

  const conflicts = conflictingWranglerVars(apiCwd)
  if (conflicts.length > 0) {
    return {
      ok: false,
      messages: [
        `Cannot upload secrets while these keys remain in apps/api/wrangler.jsonc "vars": ${conflicts.join(', ')}`,
        'Remove "vars" for these keys, then:',
        '  1. pnpm deploy:api',
        '  2. CONFIG_ENCRYPTION_KEY=... pnpm cf:put-secrets',
      ],
    }
  }

  try {
    const result = await deps.whoami(apiCwd)
    messages.push(`Authenticated: ${result.stdout}`)
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      messages: [`Not authenticated — run \`wrangler login\` first. (${message})`],
    }
  }

  let existing: string[]
  try {
    existing = await deps.listSecrets(apiCwd)
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, messages: [...messages, `Cannot list existing Worker secrets: ${message}`] }
  }

  const needsCek = !existing.includes('CONFIG_ENCRYPTION_KEY') || rotate.includes('CONFIG_ENCRYPTION_KEY')
  const configEncryptionKey = needsCek ? await options.readConfigEncryptionKey() : ''

  const plan = planCoreSecrets({
    existing,
    rotate,
    configEncryptionKey,
    initialAdminPassword: options.initialAdminPassword,
    proxySharedSecret: options.proxySharedSecret,
    generateJwt: generateSecret,
  })
  if (plan.errors.length > 0) {
    return {
      ok: false,
      messages: [
        ...messages,
        ...plan.errors,
        'Usage: CONFIG_ENCRYPTION_KEY=... pnpm cf:put-secrets   (or pipe the key on stdin)',
      ],
    }
  }

  for (const name of plan.skipped)
    messages.push(`${name}: already set on the Worker — skipped (use --rotate ${name} to overwrite)`)
  messages.push(...plan.notes)

  const confirmed = await deps.confirmRotation(plan.needsConfirmation, options.yes ?? false)
  messages.push(...confirmed.messages)
  if (!confirmed.ok)
    return { ok: false, messages }

  for (const upload of plan.uploads) {
    try {
      await deps.putSecret(upload.name, upload.value, apiCwd)
      messages.push(`${upload.name}: set (${upload.source === 'generated' ? 'auto-generated' : 'provided'}, not printed)`)
    }
    catch (err) {
      return { ok: false, messages: [...messages, formatSecretPutError(upload.name, err)] }
    }
  }

  if (!options.initialAdminPassword?.trim() && !existing.includes('INITIAL_ADMIN_PASSWORD')) {
    messages.push('INITIAL_ADMIN_PASSWORD: skipped (env not set). Without it, no admin is created on an empty database —')
    messages.push('  rerun with INITIAL_ADMIN_PASSWORD=... pnpm cf:put-secrets before first login.')
  }

  if (!options.proxySharedSecret?.trim() && !existing.includes('PROXY_SHARED_SECRET')) {
    messages.push('PROXY_SHARED_SECRET: skipped (env not set). Without it the Worker cannot see real client IPs behind the Admin proxy —')
    messages.push('  generate one (e.g. `openssl rand -base64 32`) and pass the same value to both: PROXY_SHARED_SECRET=... pnpm cf:put-secrets, then PROXY_SHARED_SECRET=... pnpm deploy:admin ...')
  }

  if (plan.uploads.some(upload => upload.name === 'CONFIG_ENCRYPTION_KEY')) {
    messages.push('')
    messages.push('Keep CONFIG_ENCRYPTION_KEY in your password manager — it is not stored locally.')
    messages.push('Set it before saving R2 credentials in Admin → Cloudflare.')
  }

  return { ok: true, messages }
}
