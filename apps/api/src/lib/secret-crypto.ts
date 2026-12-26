import { ServerMisconfiguredError } from './env.js'

const ENC_PREFIX = 'enc:v1:'

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))
  return crypto.subtle.importKey('raw', hash, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes)
    binary += String.fromCharCode(byte)
  return btoa(binary)
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++)
    bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function isEncryptedSecret(value: string): boolean {
  return value.startsWith(ENC_PREFIX)
}

export async function encryptSecret(plaintext: string, encryptionKey: string): Promise<string> {
  if (!plaintext)
    return ''
  // 不再在缺 key 时静默存明文；本地开发由 configEncryptionKey 提供开发 key
  if (!encryptionKey)
    throw new ServerMisconfiguredError('CONFIG_ENCRYPTION_KEY is required to store secrets')

  const key = await deriveAesKey(encryptionKey)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(plaintext),
  )
  const payload = new Uint8Array(iv.byteLength + ciphertext.byteLength)
  payload.set(iv, 0)
  payload.set(new Uint8Array(ciphertext), iv.byteLength)
  return `${ENC_PREFIX}${toBase64(payload)}`
}

export async function decryptSecret(stored: string, encryptionKey: string): Promise<string> {
  if (!stored)
    return ''
  if (!isEncryptedSecret(stored))
    return stored
  if (!encryptionKey)
    throw new Error('CONFIG_ENCRYPTION_KEY is required to decrypt stored secrets')

  const key = await deriveAesKey(encryptionKey)
  const payload = fromBase64(stored.slice(ENC_PREFIX.length))
  const iv = payload.slice(0, 12)
  const ciphertext = payload.slice(12)
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext)
  return new TextDecoder().decode(plaintext)
}
