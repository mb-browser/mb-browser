import { describe, expect, it } from 'vitest'
import { issueAccessToken, verifyAccessToken, verifyRefreshToken } from './jwt.js'

/** 任何畸形 token 都返回 null，不抛出。 */
const SECRET = 'jwt-malformed-test-secret'

function b64url(s: string | Uint8Array): string {
  const bytes = typeof s === 'string' ? new TextEncoder().encode(s) : s
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function signRaw(head: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const data = `${b64url(head)}.${b64url(body)}`
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)))
  return `${data}.${b64url(sig)}`
}

describe('verifyJwt with malformed input', () => {
  it.each(['a.b.!!!', '!!!.!!!.!!!', 'a.b', 'a', '', 'a.b.c.d', '..'])('%j → null', async (token) => {
    await expect(verifyAccessToken(token, SECRET)).resolves.toBeNull()
    await expect(verifyRefreshToken(token, SECRET)).resolves.toBeNull()
  })

  it('validly signed but non-JSON payload → null', async () => {
    const token = await signRaw('{"alg":"HS256"}', 'not json at all')
    await expect(verifyAccessToken(token, SECRET)).resolves.toBeNull()
  })

  it('validly signed JSON that is not an object → null', async () => {
    for (const body of ['null', '[]', '42', '"str"'])
      await expect(verifyAccessToken(await signRaw('{"alg":"HS256"}', body), SECRET)).resolves.toBeNull()
  })

  it('a real token still verifies', async () => {
    const token = await issueAccessToken({ sub: 'u', username: 'u', role: 'user', sid: 's' }, SECRET, 300)
    await expect(verifyAccessToken(token, SECRET)).resolves.toMatchObject({ sub: 'u', sid: 's' })
  })
})
