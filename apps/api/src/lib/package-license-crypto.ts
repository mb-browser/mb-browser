import { PACKAGE_DEK_HKDF_INFO, type PackageLaunchTokenClaims } from '@mb-browser/shared'

/**
 * ADR-022：许可服务的密码学原语。
 * - license key：32 字节随机值，服务端只存 HMAC 摘要；
 * - DEK：服务端 KEK 包装；下发给客户端时再用 licenseKey + machineHash 派生密钥二次包装；
 * - 启动令牌：ECDSA P-256（WebCrypto）签名，客户端内置公钥验签。
 */

export interface LicenseEnv {
  /** base64(32 字节 AES key)，用于包装 DEK。 */
  LICENSE_KEK?: string
  /** base64(PKCS8 P-256 私钥)，用于签发启动令牌。 */
  LICENSE_SIGNING_PRIVATE_KEY?: string
  /** 任意高熵字符串，用于 license key 摘要。 */
  LICENSE_KEY_PEPPER?: string
}

export interface WrappedDek {
  /** base64(nonce || AES-GCM ciphertext)。 */
  wrapped: string
  /** base64(12 字节 nonce)，便于调试/审计；客户端可直接从 wrapped 前缀读取。 */
  nonce: string
}

function requireSecret(env: LicenseEnv, name: keyof LicenseEnv): string {
  const value = env[name]?.trim()
  if (!value)
    throw new Error(`${name} is not configured`)
  return value
}

export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes)
    binary += String.fromCharCode(byte)
  return btoa(binary)
}

export function fromBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++)
    bytes[i] = binary.charCodeAt(i)
  return bytes
}

function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}

/** 稳定 JSON：对象 key 递归排序，数组保持顺序。 */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined)
    return 'null'
  if (typeof value !== 'object')
    return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value))
    return `[${value.map(item => canonicalJson(item)).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
}

export function generateLicenseKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return `mbl_${toBase64Url(bytes)}`
}

export async function hashLicenseKey(licenseKey: string, pepper: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    utf8(pepper),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const digest = await crypto.subtle.sign('HMAC', key, utf8(licenseKey))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

export function generateDek(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return toBase64(bytes)
}

async function importKek(env: LicenseEnv): Promise<CryptoKey> {
  const bytes = fromBase64(requireSecret(env, 'LICENSE_KEK'))
  if (bytes.byteLength !== 32)
    throw new Error('LICENSE_KEK must decode to 32 bytes')
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

async function aesGcmEncrypt(key: CryptoKey, plaintext: Uint8Array): Promise<WrappedDek> {
  const nonce = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, plaintext)
  const payload = new Uint8Array(nonce.byteLength + ciphertext.byteLength)
  payload.set(nonce, 0)
  payload.set(new Uint8Array(ciphertext), nonce.byteLength)
  return {
    wrapped: toBase64(payload),
    nonce: toBase64(nonce),
  }
}

export async function wrapDekWithKek(env: LicenseEnv, dek: string): Promise<WrappedDek> {
  const key = await importKek(env)
  return aesGcmEncrypt(key, fromBase64(dek))
}

export async function unwrapDekWithKek(env: LicenseEnv, wrapped: string): Promise<string> {
  const key = await importKek(env)
  const payload = fromBase64(wrapped)
  const nonce = payload.slice(0, 12)
  const ciphertext = payload.slice(12)
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, ciphertext)
  return toBase64(new Uint8Array(plaintext))
}

/**
 * 下发给客户端的 DEK：HKDF(licenseKey, salt=machineHash) → AES-GCM。
 * 服务端能重算；客户端用同样派生解包。
 */
export async function wrapDekForMachine(input: {
  dek: string
  licenseKey: string
  machineHash: string
}): Promise<WrappedDek> {
  const ikm = await crypto.subtle.importKey(
    'raw',
    utf8(input.licenseKey),
    'HKDF',
    false,
    ['deriveKey'],
  )
  const key = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: utf8(input.machineHash),
      info: utf8(PACKAGE_DEK_HKDF_INFO),
    },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
  return aesGcmEncrypt(key, fromBase64(input.dek))
}

/** 客户端复用的反向操作（也用于 API 测试）。 */
export async function unwrapDekForMachine(input: {
  wrapped: string
  licenseKey: string
  machineHash: string
}): Promise<string> {
  const ikm = await crypto.subtle.importKey(
    'raw',
    utf8(input.licenseKey),
    'HKDF',
    false,
    ['deriveKey'],
  )
  const key = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: utf8(input.machineHash),
      info: utf8(PACKAGE_DEK_HKDF_INFO),
    },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  )
  const payload = fromBase64(input.wrapped)
  const nonce = payload.slice(0, 12)
  const ciphertext = payload.slice(12)
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, ciphertext)
  return toBase64(new Uint8Array(plaintext))
}

async function importSigningKey(env: LicenseEnv): Promise<CryptoKey> {
  const bytes = fromBase64(requireSecret(env, 'LICENSE_SIGNING_PRIVATE_KEY'))
  return crypto.subtle.importKey(
    'pkcs8',
    bytes,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
}

export type LaunchTokenSigner = (claims: PackageLaunchTokenClaims) => Promise<string>

/**
 * 先导入私钥、再返回签名函数。
 * 私钥缺失或格式不对在这里就抛出，调用方可以在扣次数之前发现。
 */
export async function prepareLaunchTokenSigner(env: LicenseEnv): Promise<LaunchTokenSigner> {
  const key = await importSigningKey(env)
  return async (claims) => {
    const signature = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      utf8(canonicalJson(claims)),
    )
    return toBase64(new Uint8Array(signature))
  }
}

export async function signLaunchToken(
  env: LicenseEnv,
  claims: PackageLaunchTokenClaims,
): Promise<string> {
  return (await prepareLaunchTokenSigner(env))(claims)
}

/** 测试/服务端自检用；客户端应在 core 内用内置公钥验签。 */
export async function verifyLaunchToken(
  publicKeyBase64: string,
  claims: PackageLaunchTokenClaims,
  signatureBase64: string,
): Promise<boolean> {
  const publicKey = await crypto.subtle.importKey(
    'spki',
    fromBase64(publicKeyBase64),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  )
  return crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    publicKey,
    fromBase64(signatureBase64),
    utf8(canonicalJson(claims)),
  )
}

export function readLicenseEnv(env: object): LicenseEnv {
  const record = env as Record<string, unknown>
  const read = (name: string): string | undefined => {
    const value = record[name]
    return typeof value === 'string' && value.trim() ? value.trim() : undefined
  }
  return {
    LICENSE_KEK: read('LICENSE_KEK'),
    LICENSE_SIGNING_PRIVATE_KEY: read('LICENSE_SIGNING_PRIVATE_KEY'),
    LICENSE_KEY_PEPPER: read('LICENSE_KEY_PEPPER'),
  }
}