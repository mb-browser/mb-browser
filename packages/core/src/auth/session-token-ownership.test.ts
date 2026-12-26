import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApiClient } from '../api/client.js'
import { createMbRuntime } from '../runtime/mb-runtime.js'
import { createFileSettingsStoreSync, createMemorySettingsStore } from '../settings/file-store.js'
import { createSessionRefreshController } from './session-refresh.js'

function deferredFetch() {
  let resolve!: (value: unknown) => void
  const pending = new Promise((r) => {
    resolve = r
  })
  const fetchMock = vi.fn().mockReturnValue(pending)
  vi.stubGlobal('fetch', fetchMock)
  return {
    fetchMock,
    reply401: () => resolve({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      json: async () => ({ error: 'Session expired. Please sign in again.' }),
    }),
  }
}

const FAR = () => Date.now() + 60 * 60_000

// 迟到的 401 只能清掉「发请求时用的那个会话」
describe('ApiClient 401 vs. a newer session', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('does not clear a session that was created after the request was sent', async () => {
    const session = { apiBaseUrl: 'http://example.test', accessToken: 'tok-old', refreshToken: 'ref-old', accessTokenExpiresAt: FAR() }
    const clearSession = vi.fn()
    const sessionRefresh = createSessionRefreshController({
      getSession: () => session,
      updateSession: vi.fn(),
      clearSession,
    })
    const { reply401 } = deferredFetch()
    const api = createApiClient({ baseUrl: 'http://example.test', token: 'tok-old', sessionRefresh })

    const pending = api.listBrowsers()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
    // 用户在请求在途时重新登录
    session.accessToken = 'tok-new'
    session.refreshToken = 'ref-new'
    reply401()

    await expect(pending).rejects.toMatchObject({ name: 'SessionExpiredError' })
    expect(clearSession).not.toHaveBeenCalled()
  })

  it.each([
    ['getSyncHead', (api: ReturnType<typeof createApiClient>) => api.getSyncHead('b1')],
    ['downloadBundle', (api: ReturnType<typeof createApiClient>) => api.downloadBundle('b1')],
    ['downloadStorageState', (api: ReturnType<typeof createApiClient>) => api.downloadStorageState('b1')],
  ])('%s: a 401 on a direct fetch clears the session it used and reports session expiry', async (_name, call) => {
    const session = { apiBaseUrl: 'http://example.test', accessToken: 'tok-revoked', refreshToken: 'ref-revoked', accessTokenExpiresAt: FAR() }
    const clearSession = vi.fn()
    const sessionRefresh = createSessionRefreshController({
      getSession: () => session,
      updateSession: vi.fn(),
      clearSession,
    })
    const { reply401 } = deferredFetch()
    const api = createApiClient({ baseUrl: 'http://example.test', token: 'tok-revoked', sessionRefresh })

    const pending = call(api)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
    reply401()

    await expect(pending).rejects.toMatchObject({ name: 'SessionExpiredError' })
    expect(clearSession).toHaveBeenCalledTimes(1)
  })

  it('does not clear when the request went out while no session existed', async () => {
    // 会话过期后保留的实例仍在发请求：盘上已无 token，client 里是旧 token
    const session: { apiBaseUrl: string, accessToken?: string, refreshToken?: string, accessTokenExpiresAt?: number } = { apiBaseUrl: 'http://example.test' }
    const clearSession = vi.fn()
    const sessionRefresh = createSessionRefreshController({
      getSession: () => session,
      updateSession: vi.fn(),
      clearSession,
    })
    const { reply401 } = deferredFetch()
    const api = createApiClient({ baseUrl: 'http://example.test', token: 'tok-old', sessionRefresh })

    const pending = api.listBrowsers()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
    session.accessToken = 'tok-new'
    session.refreshToken = 'ref-new'
    session.accessTokenExpiresAt = FAR()
    reply401()

    await expect(pending).rejects.toMatchObject({ name: 'SessionExpiredError' })
    expect(clearSession).not.toHaveBeenCalled()
  })

  it('clears with the persisted refresh token when the session is still the one that failed', async () => {
    const session = { apiBaseUrl: 'http://example.test', accessToken: 'tok', refreshToken: 'ref', accessTokenExpiresAt: FAR() }
    const clearSession = vi.fn()
    const sessionRefresh = createSessionRefreshController({
      getSession: () => session,
      updateSession: vi.fn(),
      clearSession,
    })
    const { reply401 } = deferredFetch()
    const api = createApiClient({ baseUrl: 'http://example.test', token: 'tok', sessionRefresh })
    const pending = api.listBrowsers()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
    reply401()
    await expect(pending).rejects.toMatchObject({ name: 'SessionExpiredError' })
    expect(clearSession).toHaveBeenCalledWith('ref')
  })

  it('runtime on a memory store keeps the new session on a late 401', async () => {
    const store = createMemorySettingsStore({ apiBaseUrl: 'http://example.test', accessToken: 'tok-old', refreshToken: 'ref-old', accessTokenExpiresAt: FAR() })
    const { reply401 } = deferredFetch()
    const { api } = createMbRuntime(store.get(), { settingsStore: store })
    const pending = api.listBrowsers()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
    store.update({ accessToken: 'tok-new', refreshToken: 'ref-new', accessTokenExpiresAt: FAR() })
    reply401()
    await expect(pending).rejects.toMatchObject({ name: 'SessionExpiredError' })
    expect(store.get().accessToken).toBe('tok-new')
    expect(store.get().refreshToken).toBe('ref-new')
  })
})

describe('file settings store clearSession (compare-and-clear)', () => {
  it('leaves a session that another writer has replaced', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-clear-session-'))
    const path = join(dir, 'settings.json')
    const store = createFileSettingsStoreSync(path)
    store.update({ accessToken: 'tok-a', refreshToken: 'ref-a', accessTokenExpiresAt: 1, username: 'alice', diagnosticsUpload: true })

    // 另一个写入方已换成新会话
    const onDisk = JSON.parse(await readFile(path, 'utf8'))
    await writeFile(path, JSON.stringify({ ...onDisk, accessToken: 'tok-b', refreshToken: 'ref-b' }))

    store.clearSession!('ref-a')
    expect(store.get().accessToken).toBe('tok-b')
    expect(store.get().refreshToken).toBe('ref-b')
  })

  it('clears tokens and diagnostics consent but keeps username when the token matches', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-clear-session-'))
    const path = join(dir, 'settings.json')
    const store = createFileSettingsStoreSync(path)
    store.update({ accessToken: 'tok-a', refreshToken: 'ref-a', accessTokenExpiresAt: 1, username: 'alice', diagnosticsUpload: true })

    store.clearSession!('ref-a')
    const disk = JSON.parse(await readFile(path, 'utf8'))
    expect(disk.accessToken).toBeUndefined()
    expect(disk.refreshToken).toBeUndefined()
    expect(disk.accessTokenExpiresAt).toBeUndefined()
    expect(disk.diagnosticsUpload).toBe(false)
    expect(disk.username).toBe('alice')
  })
})
