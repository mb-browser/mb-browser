import { describe, expect, it } from 'vitest'
import {
  classifyRefreshFailure,
  createSessionExpiryGate,
  decodeAccessTokenExpMs,
  isSessionExpiredFailure,
  resolveExpiresMs,
  resolveRefreshFailureAction,
  shouldRefreshAccessToken,
} from './admin-session.js'

function jwtWithPayload(payload: Record<string, unknown>): string {
  const b64 = (value: unknown) => btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${b64({ alg: 'HS256' })}.${b64(payload)}.sig`
}

describe('decodeAccessTokenExpMs', () => {
  it('reads exp (seconds) as milliseconds', () => {
    expect(decodeAccessTokenExpMs(jwtWithPayload({ exp: 1_800_000_000 }))).toBe(1_800_000_000_000)
  })

  it('returns undefined for malformed tokens', () => {
    expect(decodeAccessTokenExpMs('not-a-jwt')).toBeUndefined()
    expect(decodeAccessTokenExpMs('a.%%%.c')).toBeUndefined()
    expect(decodeAccessTokenExpMs(jwtWithPayload({ sub: 'u1' }))).toBeUndefined()
  })
})

describe('resolveExpiresMs', () => {
  const now = 1_700_000_000_000

  it('prefers expiresAt', () => {
    expect(resolveExpiresMs({ expiresAt: 123, expires: 456_000_000_000_000 }, now)).toBe(123)
  })

  it('treats small numeric expires as seconds', () => {
    expect(resolveExpiresMs({ expires: 1_800_000_000 }, now)).toBe(1_800_000_000_000)
    expect(resolveExpiresMs({ expires: 1_800_000_000_000 }, now)).toBe(1_800_000_000_000)
  })

  it('parses digit strings and date strings', () => {
    expect(resolveExpiresMs({ expires: '1800000000000' }, now)).toBe(1_800_000_000_000)
    expect(resolveExpiresMs({ expires: '2030/01/02 03:04:05' }, now)).toBe(new Date('2030-01-02 03:04:05').getTime())
  })

  it('accepts Date', () => {
    expect(resolveExpiresMs({ expires: new Date(1_800_000_000_000) }, now)).toBe(1_800_000_000_000)
  })

  it('falls back to the JWT exp, then to now + 2h', () => {
    expect(resolveExpiresMs({ accessToken: jwtWithPayload({ exp: 1_800_000_000 }) }, now)).toBe(1_800_000_000_000)
    expect(resolveExpiresMs({ accessToken: 'garbage' }, now)).toBe(now + 2 * 60 * 60 * 1000)
  })
})

describe('shouldRefreshAccessToken', () => {
  it('refreshes only inside the window before expiry', () => {
    const expires = 10 * 60 * 1000
    expect(shouldRefreshAccessToken(expires, expires - 5 * 60 * 1000 - 1)).toBe(false)
    expect(shouldRefreshAccessToken(expires, expires - 5 * 60 * 1000)).toBe(true)
    expect(shouldRefreshAccessToken(expires, expires + 1)).toBe(true)
  })
})

describe('isSessionExpiredFailure', () => {
  it('treats 401 as an expired session', () => {
    expect(isSessionExpiredFailure({ status: 401 })).toBe(true)
    expect(isSessionExpiredFailure({ status: 401, code: 'unauthorized' })).toBe(true)
    expect(isSessionExpiredFailure({ status: 401, code: 'session_expired' })).toBe(true)
  })

  it('does not treat a wrong password as an expired session', () => {
    expect(isSessionExpiredFailure({ status: 401, code: 'password_incorrect' })).toBe(false)
    expect(isSessionExpiredFailure({ status: 401, code: 'invalid_credentials' })).toBe(false)
  })

  it('recognises SessionExpiredError by name', () => {
    expect(isSessionExpiredFailure({ name: 'SessionExpiredError' })).toBe(true)
  })

  it('ignores other failures', () => {
    expect(isSessionExpiredFailure({ status: 403, code: 'forbidden' })).toBe(false)
    expect(isSessionExpiredFailure({ status: 500 })).toBe(false)
    expect(isSessionExpiredFailure({})).toBe(false)
    expect(isSessionExpiredFailure({ name: 'TypeError' })).toBe(false)
  })
})

describe('classifyRefreshFailure', () => {
  it('server rejections end the session', () => {
    for (const status of [400, 401, 403, 404])
      expect(classifyRefreshFailure(status)).toBe('rejected')
  })

  it('network errors, throttling and 5xx are transient', () => {
    for (const status of [undefined, 408, 429, 500, 502, 503])
      expect(classifyRefreshFailure(status)).toBe('transient')
  })
})

describe('resolveRefreshFailureAction', () => {
  const expiresMs = 1_000_000

  it('rejected refresh always clears the session', () => {
    expect(resolveRefreshFailureAction({ status: 401, expiresMs, now: 0 })).toBe('clear_session')
  })

  it('transient failure keeps using a still-valid access token', () => {
    expect(resolveRefreshFailureAction({ status: undefined, expiresMs, now: expiresMs - 1 })).toBe('use_current_token')
  })

  it('transient failure with an expired access token fails the request without logging out', () => {
    expect(resolveRefreshFailureAction({ status: 503, expiresMs, now: expiresMs })).toBe('fail_request')
  })
})

describe('createSessionExpiryGate', () => {
  it('fires once per session', () => {
    const gate = createSessionExpiryGate()
    expect(gate.trigger()).toBe(true)
    expect(gate.trigger()).toBe(false)
    gate.reset()
    expect(gate.trigger()).toBe(true)
  })
})
