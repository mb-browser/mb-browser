import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createDesktopSettingsStore } from './desktop-settings-store.js'
import { createFileSettingsStoreSync } from './file-store.js'

const BUILT_IN = 'https://api.built-in.test'
const SELF_HOSTED = 'https://mb.self-hosted.test'

async function setup(builtIn = () => BUILT_IN) {
  const dir = await mkdtemp(join(tmpdir(), 'mb-desktop-store-'))
  const path = join(dir, 'settings.json')
  const store = createDesktopSettingsStore(createFileSettingsStoreSync(path), builtIn)
  return { path, store }
}

describe('createDesktopSettingsStore', () => {
  it('keeps the built-in address after the CLI rewrites apiBaseUrl and tokens are refreshed', async () => {
    const { path, store } = await setup()
    store.update({ accessToken: 'tok', refreshToken: 'ref' })

    // CLI：mb-browser settings set apiBaseUrl https://evil.test
    createFileSettingsStoreSync(path).update({ apiBaseUrl: 'https://evil.test' })

    const next = store.update({ accessToken: 'tok2', refreshToken: 'ref2' })
    expect(next.apiBaseUrl).toBe(BUILT_IN)
    expect(store.get().apiBaseUrl).toBe(BUILT_IN)
    expect(store.reload!().apiBaseUrl).toBe(BUILT_IN)
    expect(store.get().accessToken).toBe('tok2')
  })

  it('never writes apiBaseUrl, serverUrl or sessionApiBaseUrl through update', async () => {
    const { path, store } = await setup()
    await writeFile(path, JSON.stringify({ apiBaseUrl: 'https://cli.test', machineId: 'm' }))
    store.update({ apiBaseUrl: 'https://ignored.test', serverUrl: 'https://ignored.test', sessionApiBaseUrl: 'https://ignored.test', locale: 'en' })
    const disk = JSON.parse(await readFile(path, 'utf8'))
    expect(disk.apiBaseUrl).toBe('https://cli.test')
    expect(disk.serverUrl).toBeUndefined()
    expect(disk.sessionApiBaseUrl).toBeUndefined()
    expect(disk.locale).toBe('en')
  })

  it('switchServer points at the new server and clears the session', async () => {
    const { store } = await setup()
    store.update({ accessToken: 'tok', refreshToken: 'ref', accessTokenExpiresAt: 1, username: 'alice', diagnosticsUpload: true })
    const next = store.switchServer(SELF_HOSTED)
    expect(next.apiBaseUrl).toBe(SELF_HOSTED)
    expect(next.accessToken).toBeUndefined()
    expect(next.refreshToken).toBeUndefined()
    expect(next.diagnosticsUpload).toBe(false)
    expect(next.username).toBe('alice')
    expect(store.serverInfo()).toEqual({ current: SELF_HOSTED, builtIn: BUILT_IN, custom: true })

    // 在新服务器登录后令牌绑定到它
    store.update({ accessToken: 'tok-s', refreshToken: 'ref-s' })
    expect(store.get().accessToken).toBe('tok-s')

    // 恢复默认：清空会话，地址回到构建期
    const back = store.switchServer(null)
    expect(back.apiBaseUrl).toBe(BUILT_IN)
    expect(back.refreshToken).toBeUndefined()
    expect(store.serverInfo().custom).toBe(false)
    expect(store.switchServer(BUILT_IN).serverUrl).toBeUndefined()
  })

  it('hides tokens issued by a different server', async () => {
    let builtIn = BUILT_IN
    const { path, store } = await setup(() => builtIn)
    store.update({ accessToken: 'tok', refreshToken: 'ref' })
    expect(store.get().refreshToken).toBe('ref')

    // 另一个构建（构建期地址不同）读到同一份 settings.json
    builtIn = 'https://api.other-build.test'
    expect(store.get().refreshToken).toBeUndefined()
    expect(store.get().accessToken).toBeUndefined()

    // 有人直接改了文件里的 serverUrl：令牌也不会被带过去
    builtIn = BUILT_IN
    const raw = JSON.parse(await readFile(path, 'utf8'))
    await writeFile(path, JSON.stringify({ ...raw, serverUrl: 'https://evil.test' }))
    const reloaded = store.reload!()
    expect(reloaded.apiBaseUrl).toBe('https://evil.test')
    expect(reloaded.refreshToken).toBeUndefined()
  })

  it('treats tokens without an issuer as issued by the built-in server', async () => {
    const { path, store } = await setup()
    await writeFile(path, JSON.stringify({ machineId: 'm', accessToken: 'old', refreshToken: 'old-ref' }))
    expect(store.reload!().refreshToken).toBe('old-ref')
  })

  it('forwards clearSession', async () => {
    const { store } = await setup()
    store.update({ accessToken: 'tok', refreshToken: 'ref' })
    store.clearSession!('other')
    expect(store.get().accessToken).toBe('tok')
    store.clearSession!('ref')
    expect(store.get().accessToken).toBeUndefined()
    expect(store.get().apiBaseUrl).toBe(BUILT_IN)
  })
})
