import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createNodeLoopbackListener,
  fetchOAuthProviders,
  OAuthLoginError,
  oauthStateMatches,
  startOAuthLogin,
  type OAuthLoopbackResponse,
  type StartOAuthLoopbackListener,
} from './oauth-login.js'

const API = 'https://api.example.test'

/** 假监听器：记录 handler，测试里手动「发请求」。 */
function fakeListener() {
  let handler: ((req: { method: string, url: string }) => OAuthLoopbackResponse) | undefined
  const close = vi.fn(async () => {})
  const start: StartOAuthLoopbackListener = async (h) => {
    handler = h
    return { port: 49152, close }
  }
  return {
    start,
    close,
    hit: (url: string, method = 'GET') => {
      if (!handler)
        throw new Error('listener not started')
      return handler({ method, url })
    },
  }
}

/** openExternal 拿到授权地址后回调测试，返回解析后的 start 查询参数。 */
function captureOpen() {
  let resolveUrl: (url: URL) => void
  const opened = new Promise<URL>(r => (resolveUrl = r))
  const openExternal = vi.fn((url: string) => {
    resolveUrl(new URL(url))
  })
  return { opened, openExternal }
}

function sessionResponse(status = 200, body: unknown = {
  success: true,
  data: { accessToken: 'a.b.c', refreshToken: 'r', expiresAt: Date.now() + 3_600_000, username: 'gh-octo' },
}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

afterEach(() => {
  vi.useRealTimers()
})

describe('startOAuthLogin', () => {
  it('opens the start URL, accepts the callback and exchanges the code', async () => {
    const listener = fakeListener()
    const { opened, openExternal } = captureOpen()
    const fetchMock = vi.fn(async () => sessionResponse())
    const pending = startOAuthLogin({
      apiBaseUrl: `${API}/`,
      machineId: 'machine-1',
      openExternal,
      startListener: listener.start,
      fetch: fetchMock as unknown as typeof fetch,
    })

    const url = await opened
    expect(url.origin + url.pathname).toBe(`${API}/api/auth/oauth/github/start`)
    expect(url.searchParams.get('client')).toBe('desktop')
    expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:49152/callback')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('code_challenge')).toMatch(/^[\w-]{43}$/)
    const state = url.searchParams.get('state')!

    const res = listener.hit(`/callback?code=login-code&state=${encodeURIComponent(state)}`)
    expect(res.status).toBe(200)
    expect(res.html).toContain('可以返回 MB Browser 了')
    expect(res.html).not.toMatch(/<script|https?:\/\//)

    const session = await pending
    expect(session).toMatchObject({ accessToken: 'a.b.c', refreshToken: 'r', username: 'gh-octo' })
    const [endpoint, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(endpoint).toBe(`${API}/api/auth/oauth/exchange`)
    const body = JSON.parse(String(init.body))
    expect(body).toMatchObject({ code: 'login-code', machineId: 'machine-1' })
    expect(body.codeVerifier).toMatch(/^[\w.~-]{43,128}$/)
    expect(listener.close).toHaveBeenCalled()
    // 流程结束后再来的回调不会重复处理
    expect(listener.hit(`/callback?code=x&state=${state}`).status).toBe(410)
  })

  it('rejects a callback whose state does not match and never exchanges', async () => {
    const listener = fakeListener()
    const { opened, openExternal } = captureOpen()
    const fetchMock = vi.fn()
    const pending = startOAuthLogin({ apiBaseUrl: API, openExternal, startListener: listener.start, fetch: fetchMock as unknown as typeof fetch })
    await opened
    expect(listener.hit('/callback?code=c&state=forged-state-value').status).toBe(400)
    await expect(pending).rejects.toMatchObject({ code: 'oauth_state_mismatch' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(listener.close).toHaveBeenCalled()
  })

  it('maps an ?error= callback to a typed error', async () => {
    const listener = fakeListener()
    const { opened, openExternal } = captureOpen()
    const pending = startOAuthLogin({ apiBaseUrl: API, openExternal, startListener: listener.start })
    const state = (await opened).searchParams.get('state')!
    const res = listener.hit(`/callback?error=oauth_access_denied&state=${state}`)
    expect(res.html).toContain('登录未完成')
    const err = await pending.catch(e => e)
    expect(err).toBeInstanceOf(OAuthLoginError)
    expect(err.code).toBe('oauth_access_denied')
  })

  it('falls back to oauth_provider_error for a malformed error value', async () => {
    const listener = fakeListener()
    const { opened, openExternal } = captureOpen()
    const pending = startOAuthLogin({ apiBaseUrl: API, openExternal, startListener: listener.start })
    const state = (await opened).searchParams.get('state')!
    listener.hit(`/callback?error=${encodeURIComponent('<b>x</b>')}&state=${state}`)
    await expect(pending).rejects.toMatchObject({ code: 'oauth_provider_error' })
  })

  it('ignores requests to other paths without finishing', async () => {
    const listener = fakeListener()
    const { opened, openExternal } = captureOpen()
    const pending = startOAuthLogin({
      apiBaseUrl: API,
      openExternal,
      startListener: listener.start,
      fetch: (async () => sessionResponse()) as unknown as typeof fetch,
    })
    const state = (await opened).searchParams.get('state')!
    expect(listener.hit('/favicon.ico').status).toBe(404)
    expect(listener.hit(`/other?code=c&state=${state}`).status).toBe(404)
    expect(listener.hit(`/callback?code=c&state=${state}`, 'POST').status).toBe(404)
    expect(listener.close).not.toHaveBeenCalled()
    listener.hit(`/callback?code=c&state=${state}`)
    await expect(pending).resolves.toMatchObject({ username: 'gh-octo' })
  })

  it('times out and closes the listener', async () => {
    vi.useFakeTimers()
    const listener = fakeListener()
    const { opened, openExternal } = captureOpen()
    const pending = startOAuthLogin({ apiBaseUrl: API, openExternal, startListener: listener.start, timeoutMs: 1_000 })
    const settled = pending.catch(e => e)
    await opened
    await vi.advanceTimersByTimeAsync(1_001)
    expect(await settled).toMatchObject({ code: 'timeout' })
    expect(listener.close).toHaveBeenCalled()
  })

  it('cancels via AbortSignal and closes the listener', async () => {
    const listener = fakeListener()
    const { opened, openExternal } = captureOpen()
    const controller = new AbortController()
    const pending = startOAuthLogin({ apiBaseUrl: API, openExternal, startListener: listener.start, signal: controller.signal })
    await opened
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' })
    expect(listener.close).toHaveBeenCalled()
  })

  it('rejects immediately when already aborted, without starting a listener', async () => {
    const listener = fakeListener()
    const startSpy = vi.fn(listener.start)
    const controller = new AbortController()
    controller.abort()
    await expect(startOAuthLogin({ apiBaseUrl: API, openExternal: vi.fn(), startListener: startSpy, signal: controller.signal }))
      .rejects
      .toMatchObject({ code: 'cancelled' })
    expect(startSpy).not.toHaveBeenCalled()
  })

  it('surfaces account_pending from exchange', async () => {
    const listener = fakeListener()
    const { opened, openExternal } = captureOpen()
    const fetchMock = vi.fn(async () => sessionResponse(403, { success: false, message: 'Account is pending approval', code: 'account_pending', data: null }))
    const pending = startOAuthLogin({ apiBaseUrl: API, openExternal, startListener: listener.start, fetch: fetchMock as unknown as typeof fetch })
    const state = (await opened).searchParams.get('state')!
    listener.hit(`/callback?code=c&state=${state}`)
    await expect(pending).rejects.toMatchObject({ code: 'account_pending', status: 403 })
  })

  it('reports oauth_open_failed when the browser cannot be opened', async () => {
    const listener = fakeListener()
    await expect(startOAuthLogin({
      apiBaseUrl: API,
      openExternal: () => { throw new Error('blocked') },
      startListener: listener.start,
    })).rejects.toMatchObject({ code: 'oauth_open_failed' })
    expect(listener.close).toHaveBeenCalled()
  })
})

describe('createNodeLoopbackListener', () => {
  it('binds 127.0.0.1 on an ephemeral port and serves the handler response', async () => {
    const listener = await createNodeLoopbackListener(({ url }) =>
      url.startsWith('/callback') ? { status: 200, html: '<p>ok</p>' } : { status: 404, html: 'nf' })
    try {
      expect(listener.port).toBeGreaterThan(0)
      const ok = await fetch(`http://127.0.0.1:${listener.port}/callback?x=1`)
      expect(ok.status).toBe(200)
      expect(ok.headers.get('content-security-policy')).toContain('default-src \'none\'')
      expect(await ok.text()).toBe('<p>ok</p>')
      expect((await fetch(`http://127.0.0.1:${listener.port}/nope`)).status).toBe(404)
    }
    finally {
      await listener.close()
      await listener.close()
    }
  })
})

describe('oauthStateMatches / fetchOAuthProviders', () => {
  it('compares state strictly', () => {
    expect(oauthStateMatches('abc', 'abc')).toBe(true)
    expect(oauthStateMatches('abc', 'abd')).toBe(false)
    expect(oauthStateMatches('abc', 'abcd')).toBe(false)
    expect(oauthStateMatches('abc', null)).toBe(false)
  })

  it('returns enabled providers and treats 404 as none', async () => {
    const ok = vi.fn(async () => new Response(JSON.stringify({ providers: [{ id: 'github', name: 'GitHub' }, { id: 'evil', name: 'x' }] })))
    await expect(fetchOAuthProviders(API, { fetch: ok as unknown as typeof fetch }))
      .resolves
      .toEqual({ providers: [{ id: 'github', name: 'GitHub' }] })
    const disabled = vi.fn(async () => new Response(JSON.stringify({ code: 'oauth_disabled' }), { status: 404 }))
    await expect(fetchOAuthProviders(API, { fetch: disabled as unknown as typeof fetch })).resolves.toEqual({ providers: [] })
  })
})
