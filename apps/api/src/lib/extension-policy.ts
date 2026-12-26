/**
 * ADR-020 trust v1：扩展上传策略。
 * - open：默认兼容模式，任何通过规范化校验的包都可登记；
 * - allowlist：只允许 EXTENSION_ALLOWLIST 中列出的规范化名称、规范化 sha 或原始 sha。
 *
 * 按名称允许便于升级，但名称可被伪造；生产更推荐按 sha256 固定版本。
 */

export interface ExtensionPolicyEnv {
  EXTENSION_POLICY?: string
  EXTENSION_ALLOWLIST?: string
}

export type ExtensionPolicyMode = 'open' | 'allowlist'

export interface ExtensionPolicy {
  mode: ExtensionPolicyMode
  allowlist: string[]
}

export class ExtensionPolicyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExtensionPolicyError'
  }
}

const SHA256_RE = /^[0-9a-f]{64}$/i

export function resolveExtensionPolicy(env: ExtensionPolicyEnv): ExtensionPolicy {
  const rawMode = (env.EXTENSION_POLICY ?? 'open').trim().toLowerCase()
  if (rawMode !== 'open' && rawMode !== 'allowlist')
    throw new ExtensionPolicyError(`EXTENSION_POLICY must be "open" or "allowlist", got "${rawMode}"`)

  const allowlist = [...new Set(
    (env.EXTENSION_ALLOWLIST ?? '')
      .split(',')
      .map(item => item.trim())
      .filter(Boolean)
      .map(item => SHA256_RE.test(item) ? item.toLowerCase() : item),
  )]
  return { mode: rawMode, allowlist }
}

export function isExtensionAllowed(
  policy: ExtensionPolicy,
  input: { name: string, sha256: string, originalSha256: string },
): boolean {
  if (policy.mode === 'open')
    return true
  if (policy.allowlist.length === 0)
    return false
  return policy.allowlist.some(entry =>
    entry === input.name
    || entry === input.sha256
    || entry === input.originalSha256,
  )
}