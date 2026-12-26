const ITERATIONS = 100_000
const SALT_BYTES = 16
const KEY_BYTES = 32

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const b of bytes)
    binary += String.fromCharCode(b)
  return btoa(binary)
}

function fromBase64(encoded: string): Uint8Array {
  const binary = atob(encoded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++)
    out[i] = binary.charCodeAt(i)
  return out
}

async function deriveKey(password: string, salt: Uint8Array): Promise<ArrayBuffer> {
  const enc = new TextEncoder()
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  )
  return crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations: ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    KEY_BYTES * 8,
  )
}

/**
 * 用户不存在时用于验密的假哈希（固定盐、同迭代次数），使响应时间与真实用户一致。
 * 任何密码都不会与之匹配（派生结果不可能是全零）。
 */
export const DUMMY_PASSWORD_HASH = 'bWItYnJvd3Nlci1kdW1teQ==:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='

/**
 * ADR-023：第三方登录自动建出的账号写入这个值。它不是 `salt:hash` 格式，
 * verifyPassword 直接返回 false（不抛错），所以这类账号无法用口令登录，直到 Admin 为它设置口令。
 */
export const UNUSABLE_PASSWORD_HASH = '!oauth-only'

export function isUsablePasswordHash(stored: string): boolean {
  return stored !== UNUSABLE_PASSWORD_HASH && stored.includes(':')
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES))
  const derived = new Uint8Array(await deriveKey(password, salt))
  return `${toBase64(salt)}:${toBase64(derived)}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [saltB64, hashB64] = stored.split(':')
  if (!saltB64 || !hashB64)
    return false
  const salt = fromBase64(saltB64)
  const expected = fromBase64(hashB64)
  const derived = new Uint8Array(await deriveKey(password, salt))
  if (derived.length !== expected.length)
    return false
  let diff = 0
  for (let i = 0; i < derived.length; i++)
    diff |= derived[i]! ^ expected[i]!
  return diff === 0
}

export async function hashToken(token: string): Promise<string> {
  const enc = new TextEncoder()
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(token))
  return toBase64(new Uint8Array(digest))
}
