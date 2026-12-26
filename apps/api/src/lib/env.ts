/**
 * 运行环境与密钥解析：生产缺密钥时 fail-closed，不回退到仓库里的弱默认值。
 * 「本地开发」只认显式 ENVIRONMENT=local（`pnpm dev:api` 通过 --var 注入，.dev.vars 也可设）；
 * 未设置一律按生产处理。
 */

export const DEV_JWT_SECRET = 'dev-jwt-secret-change-me'
export const DEV_CONFIG_ENCRYPTION_KEY = 'dev-config-encryption-key-change-me'

/** 服务端配置缺失：由 apiErrorHandler 映射为 503 server_misconfigured。 */
export class ServerMisconfiguredError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ServerMisconfiguredError'
  }
}

interface RuntimeVars {
  ENVIRONMENT?: string
  JWT_SECRET?: string
  CONFIG_ENCRYPTION_KEY?: string
  PROXY_SHARED_SECRET?: string
}

function vars(env: Env): RuntimeVars {
  return env as unknown as RuntimeVars
}

export function isLocalDev(env: Env): boolean {
  return vars(env).ENVIRONMENT === 'local'
}

export function getJwtSecret(env: Env): string {
  const secret = vars(env).JWT_SECRET
  if (secret)
    return secret
  if (isLocalDev(env))
    return DEV_JWT_SECRET
  throw new ServerMisconfiguredError('JWT_SECRET is not configured')
}

/**
 * 读写 D1 加密字段用的 key。生产未配置时返回空串：读历史明文仍可用，
 * 写入由 encryptSecret 拒绝（不再静默落明文）。
 */
export function configEncryptionKey(env: Env): string {
  const key = vars(env).CONFIG_ENCRYPTION_KEY
  if (key)
    return key
  return isLocalDev(env) ? DEV_CONFIG_ENCRYPTION_KEY : ''
}

/** Admin 同源代理与 Worker 共享的 secret；未配置时不采信代理透传的客户端 IP。 */
export function proxySharedSecret(env: Env): string | undefined {
  const secret = vars(env).PROXY_SHARED_SECRET?.trim()
  return secret || undefined
}
