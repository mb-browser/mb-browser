import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMbRuntime } from '../runtime/mb-runtime.js'
import { createCliSettingsStore, redactSettings } from './cli-session.js'
import { createFileSettingsStoreSync } from './file-store.js'

/** CLI 会话与 Desktop 分开存放；输出不泄露 token；CLI 接入 refresh。 */
const roots: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  for (const r of roots.splice(0))
    await rm(r, { recursive: true, force: true })
})

async function paths() {
  const dir = await mkdtemp(join(tmpdir(), 'mb-p36-'))
  roots.push(dir)
  return { settingsPath: join(dir, 'settings.json'), sessionPath: join(dir, 'cli-session.json') }
}

describe('redactSettings', () => {
  it('drops tokens and reports their presence', () => {
    const out = redactSettings({ apiBaseUrl: 'http://x', machineId: 'm', accessToken: 'AAA', refreshToken: 'RRR', username: 'u' })
    expect(JSON.stringify(out)).not.toContain('AAA')
    expect(JSON.stringify(out)).not.toContain('RRR')
    expect(out).toMatchObject({ apiBaseUrl: 'http://x', hasAccessToken: true, hasRefreshToken: true, username: 'u' })
  })
})

describe('createCliSettingsStore', () => {
  it('stores the CLI session in its own 0600 file, never in settings.json', async () => {
    const p = await paths()
    const store = createCliSettingsStore(p)
    store.update({ apiBaseUrl: 'https://api.example.com' })
    store.update({ accessToken: 'cli-acc', refreshToken: 'cli-ref', accessTokenExpiresAt: 1, username: 'alice' })

    const shared = JSON.parse(await readFile(p.settingsPath, 'utf8'))
    expect(shared.apiBaseUrl).toBe('https://api.example.com')
    expect(shared.accessToken).toBeUndefined()
    expect(shared.refreshToken).toBeUndefined()
    const session = JSON.parse(await readFile(p.sessionPath, 'utf8'))
    expect(session).toMatchObject({ accessToken: 'cli-acc', refreshToken: 'cli-ref', username: 'alice' })
    if (process.platform !== 'win32')
      expect((await stat(p.sessionPath)).mode & 0o777).toBe(0o600)
    expect(store.get()).toMatchObject({ apiBaseUrl: 'https://api.example.com', accessToken: 'cli-acc' })
  })

  it('does not pick up (or overwrite) the Desktop session in settings.json', async () => {
    const p = await paths()
    const desktop = createFileSettingsStoreSync(p.settingsPath)
    desktop.update({ accessToken: 'desk-acc', refreshToken: 'desk-ref', username: 'bob' })
    const cli = createCliSettingsStore(p)
    expect(cli.get().accessToken).toBeUndefined()
    cli.update({ accessToken: 'cli-acc', refreshToken: 'cli-ref' })
    cli.update({ accessToken: undefined, refreshToken: undefined })
    const shared = JSON.parse(await readFile(p.settingsPath, 'utf8'))
    expect(shared).toMatchObject({ accessToken: 'desk-acc', refreshToken: 'desk-ref', username: 'bob' })
  })

  it('remembers the login audience', async () => {
    const p = await paths()
    const store = createCliSettingsStore(p)
    store.setAudience('admin')
    expect(createCliSettingsStore(p).getAudience()).toBe('admin')
  })

  it('an expired access token is refreshed automatically and the new pair is persisted', async () => {
    const p = await paths()
    await writeFile(p.settingsPath, JSON.stringify({ apiBaseUrl: 'http://api.test', machineId: 'm' }))
    const store = createCliSettingsStore(p)
    store.update({ accessToken: 'old-acc', refreshToken: 'old-ref', accessTokenExpiresAt: Date.now() - 1000 })

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/refresh-token')) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ refreshToken: 'old-ref', audience: 'client' })
        return new Response(JSON.stringify({ success: true, data: { accessToken: 'new-acc', refreshToken: 'new-ref', expiresAt: Date.now() + 7_200_000 } }), { status: 200 })
      }
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer new-acc')
      return new Response('[]', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { api } = createMbRuntime(store.get(), { settingsStore: store, audience: store.getAudience() })
    await expect(api.listBrowsers()).resolves.toEqual([])
    const session = JSON.parse(await readFile(p.sessionPath, 'utf8'))
    expect(session).toMatchObject({ accessToken: 'new-acc', refreshToken: 'new-ref' })
  })

  it('two processes refresh with the same token and the later one gets 401: it adopts the winner tokens and nothing is cleared', async () => {
    const p = await paths()
    await writeFile(p.settingsPath, JSON.stringify({ apiBaseUrl: 'http://api.test', machineId: 'm', diagnosticsUpload: true }))
    createCliSettingsStore(p).update({ accessToken: 'old-acc', refreshToken: 'old-ref', accessTokenExpiresAt: Date.now() - 1000, username: 'alice' })

    // 这里模拟的是「第二个请求落在服务端重用宽限期之外」：旧 token 已被轮换，后到的请求收到 401。
    // （宽限期内两个请求都会成功，见下一个用例。）
    let consumed = false
    const authHeaders: Array<string | null> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/refresh-token')) {
        if (!consumed) {
          consumed = true
          return new Response(JSON.stringify({ success: true, data: { accessToken: 'new-acc', refreshToken: 'new-ref', expiresAt: Date.now() + 7_200_000 } }), { status: 200 })
        }
        await new Promise(resolve => setTimeout(resolve, 20))
        return new Response(JSON.stringify({ success: false, message: 'Refresh token already used' }), { status: 401 })
      }
      authHeaders.push(new Headers(init?.headers).get('Authorization'))
      return new Response('[]', { status: 200 })
    }))

    // session-refresh 的 single-flight 是模块级的；各加载一份模块图来模拟两个独立的 CLI 进程
    async function cliProcess() {
      vi.resetModules()
      const runtime = await import('../runtime/mb-runtime.js')
      const cli = await import('./cli-session.js')
      const store = cli.createCliSettingsStore(p)
      return runtime.createMbRuntime(store.get(), { settingsStore: store, audience: store.getAudience() })
    }
    const first = await cliProcess()
    const second = await cliProcess()

    const results = await Promise.allSettled([first.api.listBrowsers(), second.api.listBrowsers()])
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(authHeaders).toEqual(['Bearer new-acc', 'Bearer new-acc'])

    const session = JSON.parse(await readFile(p.sessionPath, 'utf8'))
    expect(session).toMatchObject({ accessToken: 'new-acc', refreshToken: 'new-ref', username: 'alice' })
    expect(JSON.parse(await readFile(p.settingsPath, 'utf8')).diagnosticsUpload).toBe(true)
  })

  it('two processes refresh within the server grace window and both succeed: one valid pair is persisted', async () => {
    const p = await paths()
    await writeFile(p.settingsPath, JSON.stringify({ apiBaseUrl: 'http://api.test', machineId: 'm', diagnosticsUpload: true }))
    createCliSettingsStore(p).update({ accessToken: 'old-acc', refreshToken: 'old-ref', accessTokenExpiresAt: Date.now() - 1000, username: 'alice' })

    let issued = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/refresh-token')) {
        issued += 1
        return new Response(JSON.stringify({ success: true, data: { accessToken: `acc-${issued}`, refreshToken: `ref-${issued}`, expiresAt: Date.now() + 7_200_000 } }), { status: 200 })
      }
      return new Response('[]', { status: 200 })
    }))

    async function cliProcess() {
      vi.resetModules()
      const runtime = await import('../runtime/mb-runtime.js')
      const cli = await import('./cli-session.js')
      const store = cli.createCliSettingsStore(p)
      return runtime.createMbRuntime(store.get(), { settingsStore: store, audience: store.getAudience() })
    }
    const first = await cliProcess()
    const second = await cliProcess()
    const results = await Promise.allSettled([first.api.listBrowsers(), second.api.listBrowsers()])
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled'])

    // 最后写入的一对胜出；关键是会话文件里是同一次签发的完整一对，且没有被清空
    const session = JSON.parse(await readFile(p.sessionPath, 'utf8'))
    expect(session.username).toBe('alice')
    expect(session.accessToken).toMatch(/^acc-[12]$/)
    expect(session.refreshToken).toBe(session.accessToken.replace('acc-', 'ref-'))
    expect(JSON.parse(await readFile(p.settingsPath, 'utf8')).diagnosticsUpload).toBe(true)
  })

  it('an expired CLI session is cleared without touching shared settings', async () => {
    const p = await paths()
    await writeFile(p.settingsPath, JSON.stringify({ apiBaseUrl: 'http://api.test', machineId: 'm', diagnosticsUpload: true }))
    const store = createCliSettingsStore(p)
    store.update({ accessToken: 'old-acc', refreshToken: 'old-ref', accessTokenExpiresAt: Date.now() - 1000, username: 'alice' })
    store.setAudience('admin')
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({ success: false, message: 'Session expired. Please sign in again.' }), { status: 401 })))

    const { api } = createMbRuntime(store.get(), { settingsStore: store, audience: store.getAudience() })
    await expect(api.listBrowsers()).rejects.toThrow()

    const session = JSON.parse(await readFile(p.sessionPath, 'utf8'))
    expect(session.accessToken).toBeUndefined()
    expect(session.refreshToken).toBeUndefined()
    expect(session).toMatchObject({ username: 'alice', audience: 'admin' })
    expect(JSON.parse(await readFile(p.settingsPath, 'utf8')).diagnosticsUpload).toBe(true)
  })

  it('clearSession leaves a session another process has already replaced', async () => {
    const p = await paths()
    const store = createCliSettingsStore(p)
    store.update({ accessToken: 'peer-acc', refreshToken: 'peer-ref', accessTokenExpiresAt: 1 })
    store.clearSession!('stale-ref')
    expect(store.get()).toMatchObject({ accessToken: 'peer-acc', refreshToken: 'peer-ref' })
    store.clearSession!('peer-ref')
    expect(store.get().refreshToken).toBeUndefined()
  })
})
