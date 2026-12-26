import { buildZip, parseZip, EXTENSION_RISK_FLAGS, type BrowserExtensionRiskFlag, type ZipEntry } from '@mb-browser/shared'

/**
 * ADR-020 §2：扩展包服务端规范化。
 * - MV3-only（Chromium 146 已移除 MV2）
 * - zip-slip / 大小校验在 parseZip
 * - 跨机稳定 ID：manifest 无 key 时生成并注入 RSA 公钥（SPKI DER base64）
 *
 * Worker 侧使用，纯 Web 标准 API（crypto.subtle / TextEncoder），可单测。
 */

export const EXTENSION_MAX_ZIP_BYTES = 32 * 1024 * 1024

export interface ExtensionManifestLite {
  manifest_version?: unknown
  name?: unknown
  version?: unknown
  key?: unknown
  permissions?: unknown
  optional_permissions?: unknown
  host_permissions?: unknown
  content_scripts?: unknown
  externally_connectable?: unknown
  web_accessible_resources?: unknown
}

export interface NormalizeResult {
  /** 规范化后的包字节（未注入 key 时 = 原包） */
  bytes: Uint8Array
  /** 规范化后包哈希（R2 对象键） */
  sha256: string
  /** 用户原始包哈希 */
  originalSha256: string
  name: string
  version: string
  /** 服务端注入/沿用/用户自带的公钥（SPKI DER base64）；用于再上传复用 */
  publicKeyB64: string | null
  /** 是否由服务端注入了 key */
  keyInjected: boolean
  chromiumExtensionId: string
  sizeBytes: number
  /** manifest 权限（仅字符串、去重、限长/限量） */
  permissions: string[]
  optionalPermissions: string[]
  hostPermissions: string[]
  contentScriptMatches: string[]
  /** 风险标记；用于 UI 提示与 allowlist 策略，不替代沙箱 */
  riskFlags: BrowserExtensionRiskFlag[]
}

const HEX_RE = /^[0-9a-f]{64}$/

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++)
    out[i] = bin.charCodeAt(i)
  return out
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++)
    bin += String.fromCharCode(bytes[i]!)
  return btoa(bin)
}

/** Chromium 规则：扩展 ID = SHA256(SPKI DER) 前 128bit，十六进制 0-f 映射 a-p。 */
async function extensionIdFromDer(derBytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', derBytes as BufferSource)
  const hex = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
  let id = ''
  for (const c of hex.slice(0, 32))
    id += String.fromCharCode(97 + Number.parseInt(c, 16))
  return id
}

async function generateRsaPublicKeyB64(): Promise<string> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([0x01, 0x00, 0x01]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  ) as CryptoKeyPair
  const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey) as ArrayBuffer
  return bytesToBase64(new Uint8Array(spki))
}

const MAX_PERMISSION_ENTRIES = 64
const MAX_PERMISSION_LENGTH = 256

/** manifest 数组只接受字符串；去重、限长、限量，避免恶意清单撑爆 D1/UI。 */
function sanitizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value))
    return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string')
      continue
    const trimmed = item.trim()
    if (!trimmed || trimmed.length > MAX_PERMISSION_LENGTH || seen.has(trimmed))
      continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= MAX_PERMISSION_ENTRIES)
      break
  }
  return out
}

function contentScriptMatches(manifest: ExtensionManifestLite): string[] {
  if (!Array.isArray(manifest.content_scripts))
    return []
  const out: string[] = []
  for (const script of manifest.content_scripts) {
    if (!script || typeof script !== 'object')
      continue
    out.push(...sanitizeStringArray((script as Record<string, unknown>).matches))
  }
  return [...new Set(out)].slice(0, MAX_PERMISSION_ENTRIES)
}

function isBroadHost(value: string): boolean {
  return value === '<all_urls>'
    || value === '*://*/*'
    || value === 'http://*/*'
    || value === 'https://*/*'
}

const PERMISSION_RISK: Record<string, BrowserExtensionRiskFlag> = {
  cookies: 'cookies',
  webRequest: 'web_request',
  declarativeNetRequest: 'declarative_net_request',
  declarativeNetRequestWithHostAccess: 'declarative_net_request',
  debugger: 'debugger',
  management: 'management',
  proxy: 'proxy',
  nativeMessaging: 'native_messaging',
  scripting: 'scripting',
}

function collectRiskFlags(input: {
  permissions: string[]
  optionalPermissions: string[]
  hostPermissions: string[]
  contentScriptMatches: string[]
  externallyConnectable: unknown
  webAccessibleResources: unknown
}): BrowserExtensionRiskFlag[] {
  const flags = new Set<BrowserExtensionRiskFlag>()
  const all = [
    ...input.permissions,
    ...input.optionalPermissions,
    ...input.hostPermissions,
    ...input.contentScriptMatches,
  ]
  if (all.some(isBroadHost))
    flags.add('all_urls')
  for (const permission of [...input.permissions, ...input.optionalPermissions]) {
    const risk = PERMISSION_RISK[permission]
    if (risk)
      flags.add(risk)
  }
  if (input.externallyConnectable && typeof input.externallyConnectable === 'object') {
    const value = input.externallyConnectable as Record<string, unknown>
    if ((Array.isArray(value.matches) && value.matches.length > 0)
      || (Array.isArray(value.extension_ids) && value.extension_ids.length > 0)
      || value.accepts_tls_channel_id === true) {
      flags.add('externally_connectable')
    }
  }
  if (Array.isArray(input.webAccessibleResources) && input.webAccessibleResources.length > 0)
    flags.add('web_accessible_resources')
  return EXTENSION_RISK_FLAGS.filter(flag => flags.has(flag))
}

export interface NormalizeInput {
  zipBytes: Uint8Array
  /**
   * 同名扩展（升级）是否已有服务端生成过的 key。
   * 优先于 original_sha256 查询：版本演进时保持 Chromium ID 稳定（ADR-020 更新语义）。
   */
  findExistingKeyByName?: (name: string) => Promise<string | null>
  /** 同一 original_sha256 是否已有服务端生成过的 key（避免再上传 ID 漂移）。 */
  findExistingKey: (originalSha256: string) => Promise<string | null>
}

export async function normalizeExtensionPackage(input: NormalizeInput): Promise<NormalizeResult> {
  const { zipBytes, findExistingKey } = input
  if (zipBytes.byteLength === 0)
    throw new ExtensionNormalizeError('empty zip')
  if (zipBytes.byteLength > EXTENSION_MAX_ZIP_BYTES)
    throw new ExtensionNormalizeError('zip too large')

  const originalSha256 = await sha256Hex(zipBytes)
  let entries: ZipEntry[]
  try {
    entries = await parseZip(zipBytes, { maxTotalBytes: 64 * 1024 * 1024 })
  }
  catch (err) {
    throw new ExtensionNormalizeError(
      `bad zip: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  const manifestEntry = entries.find(e => e.name === 'manifest.json')
  if (!manifestEntry)
    throw new ExtensionNormalizeError('manifest.json not found at zip root')

  let manifest: ExtensionManifestLite
  try {
    manifest = JSON.parse(new TextDecoder().decode(manifestEntry.data)) as ExtensionManifestLite
  }
  catch {
    throw new ExtensionNormalizeError('manifest.json is not valid JSON')
  }

  if (manifest.manifest_version !== 3)
    throw new ExtensionNormalizeError('manifest_version must be 3 (MV2 unsupported)')
  const name = typeof manifest.name === 'string' ? manifest.name.trim() : ''
  const version = typeof manifest.version === 'string' ? manifest.version.trim() : ''
  if (!name || !version)
    throw new ExtensionNormalizeError('manifest requires name and version')
  if (name.length > 200 || version.length > 100)
    throw new ExtensionNormalizeError('manifest name/version too long')

  const permissions = sanitizeStringArray(manifest.permissions)
  const optionalPermissions = sanitizeStringArray(manifest.optional_permissions)
  const hostPermissions = sanitizeStringArray(manifest.host_permissions)
  const matches = contentScriptMatches(manifest)
  const riskFlags = collectRiskFlags({
    permissions,
    optionalPermissions,
    hostPermissions,
    contentScriptMatches: matches,
    externallyConnectable: manifest.externally_connectable,
    webAccessibleResources: manifest.web_accessible_resources,
  })

  let publicKeyB64: string | null = null
  let keyInjected = false
  let bytes = zipBytes
  let sha256 = originalSha256

  if (typeof manifest.key === 'string' && manifest.key.length > 0) {
    // 用户自带 key：ID 已由包内公钥固定，原样存储
    publicKeyB64 = manifest.key
  }
  else {
    const existing = (await input.findExistingKeyByName?.(name))
      ?? await findExistingKey(originalSha256)
      ?? await generateRsaPublicKeyB64()
    publicKeyB64 = existing
    keyInjected = true
    const rewritten = JSON.stringify({ ...manifest, key: publicKeyB64 }, null, 2)
    const rewrittenBytes = new TextEncoder().encode(rewritten)
    const rebuilt = buildZip(entries.map(e =>
      e.name === 'manifest.json' ? { name: e.name, data: rewrittenBytes } : e,
    ))
    bytes = rebuilt
    sha256 = await sha256Hex(bytes)
  }

  let chromiumExtensionId: string
  try {
    chromiumExtensionId = await extensionIdFromDer(base64ToBytes(publicKeyB64))
  }
  catch {
    throw new ExtensionNormalizeError('invalid manifest.key (not base64 DER)')
  }

  return {
    bytes,
    sha256,
    originalSha256,
    name,
    version,
    publicKeyB64: keyInjected ? publicKeyB64 : null,
    keyInjected,
    chromiumExtensionId,
    sizeBytes: bytes.byteLength,
    permissions,
    optionalPermissions,
    hostPermissions,
    contentScriptMatches: matches,
    riskFlags,
  }
}

export class ExtensionNormalizeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExtensionNormalizeError'
  }
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && HEX_RE.test(value)
}
