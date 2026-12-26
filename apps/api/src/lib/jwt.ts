export interface AccessClaims {
  sub: string
  username: string
  role: string
  sid: string
  type: 'access'
  exp: number
  iat: number
}

export interface RefreshClaims {
  sub: string
  jti: string
  sid: string
  type: 'refresh'
  exp: number
  iat: number
}

function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  let binary = ''
  for (const b of bytes)
    binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromB64url(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/')
  const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4))
  const binary = atob(padded + pad)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++)
    out[i] = binary.charCodeAt(i)
  return out
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
}

async function signJwt(payload: Record<string, unknown>, secret: string): Promise<string> {
  const header = { alg: 'HS256', typ: 'JWT' }
  const head = b64url(JSON.stringify(header))
  const body = b64url(JSON.stringify(payload))
  const data = `${head}.${body}`
  const key = await hmacKey(secret)
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data))
  return `${data}.${b64url(new Uint8Array(sig))}`
}

/**
 * 整个校验在 try 内——畸形 token（非 base64url 签名、段数不对、非 JSON payload）
 * 一律视为无效返回 null，不抛出（否则未鉴权请求就能触发 500 并刷 error 日志）。
 */
async function verifyJwt<T extends object>(
  token: string,
  secret: string,
): Promise<T | null> {
  try {
    const parts = token.split('.')
    if (parts.length !== 3)
      return null
    const [head, body, sig] = parts
    const data = `${head}.${body}`
    const key = await hmacKey(secret)
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      fromB64url(sig!),
      new TextEncoder().encode(data),
    )
    if (!valid)
      return null
    const json = JSON.parse(new TextDecoder().decode(fromB64url(body!))) as unknown
    if (!json || typeof json !== 'object' || Array.isArray(json))
      return null
    const claims = json as T & { exp?: number }
    if (typeof claims.exp === 'number' && claims.exp < Math.floor(Date.now() / 1000))
      return null
    return claims
  }
  catch {
    return null
  }
}

export async function issueAccessToken(
  claims: Omit<AccessClaims, 'type' | 'iat' | 'exp'>,
  secret: string,
  ttlSeconds: number,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  return signJwt({ ...claims, type: 'access', iat: now, exp: now + ttlSeconds }, secret)
}

export async function issueRefreshToken(
  userId: string,
  jti: string,
  sessionId: string,
  secret: string,
  ttlSeconds: number,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  return signJwt({ sub: userId, jti, sid: sessionId, type: 'refresh', iat: now, exp: now + ttlSeconds }, secret)
}

export async function verifyAccessToken(token: string, secret: string): Promise<AccessClaims | null> {
  const claims = await verifyJwt<AccessClaims>(token, secret)
  if (!claims || claims.type !== 'access')
    return null
  return claims
}

export async function verifyRefreshToken(token: string, secret: string): Promise<RefreshClaims | null> {
  const claims = await verifyJwt<RefreshClaims>(token, secret)
  if (!claims || claims.type !== 'refresh')
    return null
  return claims
}

export function formatExpiresDate(ttlSeconds: number): string {
  return new Date(Date.now() + ttlSeconds * 1000).toISOString()
}
