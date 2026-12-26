import { join } from 'node:path'

/**
 * 决定上传哪些 Worker secret 的纯函数。
 * 原则：远端已存在的 secret 默认**跳过**；只有显式 `--rotate <NAME>` 才覆盖。
 * 覆盖后无法挽回的 secret（KEK / pepper / 签名私钥 / CONFIG_ENCRYPTION_KEY）还需要交互确认或 `--yes`。
 */

export interface SecretFlags {
  rotate: string[]
  yes: boolean
  positional: string[]
}

export function parseSecretFlags(argv: string[]): SecretFlags {
  const rotate: string[] = []
  const positional: string[] = []
  let yes = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--yes' || arg === '-y') {
      yes = true
      continue
    }
    let value: string | undefined
    if (arg === '--rotate') {
      value = argv[++i]
      if (!value || value.startsWith('-'))
        throw new Error('--rotate requires a secret name, e.g. --rotate LICENSE_KEK')
    }
    else if (arg.startsWith('--rotate=')) {
      value = arg.slice('--rotate='.length)
      if (!value)
        throw new Error('--rotate requires a secret name, e.g. --rotate=LICENSE_KEK')
    }
    if (value !== undefined) {
      rotate.push(...value.split(',').map(item => item.trim()).filter(Boolean))
      continue
    }
    positional.push(arg)
  }
  return { rotate, yes, positional }
}

export type SecretSource = 'provided' | 'generated'

export interface SecretUpload {
  name: string
  value: string
  source: SecretSource
}

export interface SecretPlan {
  uploads: SecretUpload[]
  /** 远端已存在、本次不动的 secret。 */
  skipped: string[]
  /** 覆盖后不可逆、需要确认的 secret。 */
  needsConfirmation: string[]
  /** 本次自动生成的值（含非 secret 的公钥），写入本机 0600 文件，不打印。 */
  generated: Record<string, string>
  errors: string[]
  notes: string[]
}

function emptyPlan(): SecretPlan {
  return { uploads: [], skipped: [], needsConfirmation: [], generated: {}, errors: [], notes: [] }
}

function unknownRotate(rotate: string[], allowed: readonly string[]): string[] {
  return rotate
    .filter(name => !allowed.includes(name))
    .map(name => `--rotate ${name}: not managed by this command (allowed: ${allowed.join(', ')})`)
}

export const LICENSE_SECRET_NAMES = ['LICENSE_KEK', 'LICENSE_KEY_PEPPER', 'LICENSE_SIGNING_PRIVATE_KEY'] as const
/**
 * 覆盖后已有 wrapped_dek / license key 摘要永久失效；
 * 签名私钥轮换后，已发布的壳内置的是旧公钥，验签全部失败。
 */
const LICENSE_CONFIRM = new Set<string>(['LICENSE_KEK', 'LICENSE_KEY_PEPPER', 'LICENSE_SIGNING_PRIVATE_KEY'])

export interface LicenseSecretGenerators {
  kek: () => string
  pepper: () => string
  signing: () => { privateKey: string, publicKey: string }
}

export function planLicenseSecrets(input: {
  env: Record<string, string | undefined>
  existing: readonly string[]
  rotate: readonly string[]
  generate: LicenseSecretGenerators
}): SecretPlan & { publicKey: string | null } {
  const plan = emptyPlan()
  const value = (name: string) => input.env[name]?.trim() || ''
  const kek = value('LICENSE_KEK')
  const pepper = value('LICENSE_KEY_PEPPER')
  const privateKey = value('LICENSE_SIGNING_PRIVATE_KEY')
  const publicKey = value('MB_PACKAGE_LICENSE_PUBLIC_KEY')

  plan.errors.push(...unknownRotate([...input.rotate], LICENSE_SECRET_NAMES))

  // 三件套「要么全给、要么全生成」：KEK、pepper、签名密钥对（私钥 + 公钥）
  const provided = [Boolean(kek), Boolean(pepper), Boolean(privateKey), Boolean(publicKey)]
  if (provided.some(Boolean) && !provided.every(Boolean)) {
    plan.errors.push(
      'Provide all of LICENSE_KEK, LICENSE_KEY_PEPPER, LICENSE_SIGNING_PRIVATE_KEY and MB_PACKAGE_LICENSE_PUBLIC_KEY, or none of them (then missing secrets are generated).',
    )
  }
  if (plan.errors.length > 0)
    return { ...plan, publicKey: null }

  const allProvided = provided.every(Boolean)
  const existing = new Set(input.existing)
  const rotate = new Set(input.rotate)
  let resolvedPublicKey: string | null = allProvided ? publicKey : null

  for (const name of LICENSE_SECRET_NAMES) {
    if (existing.has(name) && !rotate.has(name)) {
      plan.skipped.push(name)
      continue
    }
    if (existing.has(name) && LICENSE_CONFIRM.has(name))
      plan.needsConfirmation.push(name)

    let secret: string
    let source: SecretSource = 'provided'
    if (name === 'LICENSE_KEK') {
      secret = allProvided ? kek : input.generate.kek()
    }
    else if (name === 'LICENSE_KEY_PEPPER') {
      secret = allProvided ? pepper : input.generate.pepper()
    }
    else if (allProvided) {
      secret = privateKey
    }
    else {
      const pair = input.generate.signing()
      secret = pair.privateKey
      resolvedPublicKey = pair.publicKey
      plan.generated.MB_PACKAGE_LICENSE_PUBLIC_KEY = pair.publicKey
    }
    if (!allProvided) {
      source = 'generated'
      plan.generated[name] = secret
    }
    plan.uploads.push({ name, value: secret, source })
  }

  if (plan.skipped.includes('LICENSE_SIGNING_PRIVATE_KEY') && !allProvided) {
    plan.notes.push('LICENSE_SIGNING_PRIVATE_KEY already exists: build the standalone shell with the public key saved when it was generated.')
  }
  return { ...plan, publicKey: resolvedPublicKey }
}

export const CORE_SECRET_NAMES = ['JWT_SECRET', 'CONFIG_ENCRYPTION_KEY', 'INITIAL_ADMIN_PASSWORD', 'PROXY_SHARED_SECRET'] as const
/** 与 Worker 的 INITIAL_ADMIN_PASSWORD_MIN_LENGTH 一致：过短的口令 Worker 不会用它创建管理员。 */
export const INITIAL_ADMIN_PASSWORD_MIN_LENGTH = 12
/** 代理 secret 等同于「可伪造客户端 IP」的凭据，不接受可猜的短值。 */
export const PROXY_SHARED_SECRET_MIN_LENGTH = 24
/** 覆盖后 D1 里已加密的 R2 凭据等无法解密。 */
const CORE_CONFIRM = new Set<string>(['CONFIG_ENCRYPTION_KEY'])

export function planCoreSecrets(input: {
  existing: readonly string[]
  rotate: readonly string[]
  configEncryptionKey: string
  initialAdminPassword?: string
  proxySharedSecret?: string
  generateJwt: () => string
}): SecretPlan {
  const plan = emptyPlan()
  plan.errors.push(...unknownRotate([...input.rotate], CORE_SECRET_NAMES))
  const existing = new Set(input.existing)
  const rotate = new Set(input.rotate)
  const cek = input.configEncryptionKey.trim()
  const adminPassword = input.initialAdminPassword?.trim() ?? ''

  // JWT_SECRET：已存在则跳过；轮换会让所有会话失效（不需要备份，故不写文件）
  if (existing.has('JWT_SECRET') && !rotate.has('JWT_SECRET')) {
    plan.skipped.push('JWT_SECRET')
  }
  else {
    if (existing.has('JWT_SECRET'))
      plan.notes.push('Rotating JWT_SECRET signs every user out.')
    plan.uploads.push({ name: 'JWT_SECRET', value: input.generateJwt(), source: 'generated' })
  }

  if (existing.has('CONFIG_ENCRYPTION_KEY') && !rotate.has('CONFIG_ENCRYPTION_KEY')) {
    plan.skipped.push('CONFIG_ENCRYPTION_KEY')
    if (cek)
      plan.notes.push('CONFIG_ENCRYPTION_KEY already exists; the provided value was ignored (use --rotate CONFIG_ENCRYPTION_KEY to overwrite).')
  }
  else if (!cek) {
    plan.errors.push('CONFIG_ENCRYPTION_KEY is required: set the CONFIG_ENCRYPTION_KEY environment variable or pipe it on stdin.')
  }
  else {
    if (existing.has('CONFIG_ENCRYPTION_KEY'))
      plan.needsConfirmation.push('CONFIG_ENCRYPTION_KEY')
    plan.uploads.push({ name: 'CONFIG_ENCRYPTION_KEY', value: cek, source: 'provided' })
  }

  if (adminPassword) {
    if (existing.has('INITIAL_ADMIN_PASSWORD') && !rotate.has('INITIAL_ADMIN_PASSWORD'))
      plan.skipped.push('INITIAL_ADMIN_PASSWORD')
    else if (adminPassword.length < INITIAL_ADMIN_PASSWORD_MIN_LENGTH)
      plan.errors.push(`INITIAL_ADMIN_PASSWORD must be at least ${INITIAL_ADMIN_PASSWORD_MIN_LENGTH} characters (the Worker refuses to create the admin with a shorter one).`)
    else
      plan.uploads.push({ name: 'INITIAL_ADMIN_PASSWORD', value: adminPassword, source: 'provided' })
  }

  const proxySecret = input.proxySharedSecret?.trim() ?? ''
  if (existing.has('PROXY_SHARED_SECRET') && !rotate.has('PROXY_SHARED_SECRET')) {
    if (proxySecret)
      plan.skipped.push('PROXY_SHARED_SECRET')
  }
  else if (proxySecret) {
    if (proxySecret.length < PROXY_SHARED_SECRET_MIN_LENGTH) {
      plan.errors.push(`PROXY_SHARED_SECRET must be at least ${PROXY_SHARED_SECRET_MIN_LENGTH} characters (e.g. \`openssl rand -base64 32\`).`)
    }
    else {
      if (existing.has('PROXY_SHARED_SECRET'))
        plan.notes.push('Rotating PROXY_SHARED_SECRET: redeploy Admin with the same value (PROXY_SHARED_SECRET=... pnpm deploy:admin ...), or the Worker ignores the client IP forwarded by the proxy until you do.')
      plan.uploads.push({ name: 'PROXY_SHARED_SECRET', value: proxySecret, source: 'provided' })
    }
  }
  else if (rotate.has('PROXY_SHARED_SECRET')) {
    plan.errors.push('--rotate PROXY_SHARED_SECRET needs a value: set the PROXY_SHARED_SECRET environment variable.')
  }

  if (plan.errors.length > 0)
    plan.uploads = []
  return plan
}

/** 覆盖确认时打印的后果说明。 */
export const ROTATION_CONSEQUENCES: Record<string, string> = {
  LICENSE_KEK: 'every stored wrapped_dek becomes undecryptable: ALL exported packages stop working permanently.',
  LICENSE_KEY_PEPPER: 'every existing license key stops matching: ALL exported packages are rejected.',
  LICENSE_SIGNING_PRIVATE_KEY: 'shells already built embed the old public key: every released package fails license verification until it is rebuilt and redistributed with the new public key.',
  CONFIG_ENCRYPTION_KEY: 'credentials already encrypted in D1 (e.g. R2 keys saved in Admin) can no longer be decrypted.',
}

/** `~/.mb-browser/secrets/<worker>-<UTC 时间戳>.env`，位于仓库外。 */
export function secretsFilePath(home: string, worker: string, now: Date): string {
  const ts = now.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '')
  const safeWorker = worker.replace(/[^\w.-]/g, '_') || 'worker'
  return join(home, '.mb-browser', 'secrets', `${safeWorker}-${ts}.env`)
}

export function formatSecretsEnvFile(values: Record<string, string>, header: string): string {
  const lines = header.split('\n').map(line => `# ${line}`)
  for (const [key, value] of Object.entries(values))
    lines.push(`${key}=${value}`)
  return `${lines.join('\n')}\n`
}
