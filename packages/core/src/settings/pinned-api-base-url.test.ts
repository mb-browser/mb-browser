import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createFileSettingsStoreSync } from './file-store.js'
import { createPinnedApiBaseUrlStore } from './pinned-api-base-url.js'

const BUILT_IN = 'https://api.built-in.test'

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'mb-pinned-url-'))
  const path = join(dir, 'settings.json')
  const store = createPinnedApiBaseUrlStore(createFileSettingsStoreSync(path), () => BUILT_IN)
  return { path, store }
}

// Desktop 只用构建期地址，不读也不写共用文件里的 apiBaseUrl
describe('createPinnedApiBaseUrlStore', () => {
  it('keeps the built-in address after the CLI rewrites apiBaseUrl and tokens are refreshed', async () => {
    const { path, store } = await setup()
    store.update({ accessToken: 'tok', refreshToken: 'ref' })

    // CLI：mb-browser settings set apiBaseUrl https://evil.test
    createFileSettingsStoreSync(path).update({ apiBaseUrl: 'https://evil.test' })

    // Desktop 下一次 token 刷新
    const next = store.update({ accessToken: 'tok2', refreshToken: 'ref2' })
    expect(next.apiBaseUrl).toBe(BUILT_IN)
    expect(store.get().apiBaseUrl).toBe(BUILT_IN)
    expect(store.reload!().apiBaseUrl).toBe(BUILT_IN)
  })

  it('never overwrites the apiBaseUrl the CLI stored', async () => {
    const { path, store } = await setup()
    await writeFile(path, JSON.stringify({ apiBaseUrl: 'https://cli.test', machineId: 'm' }))
    store.update({ apiBaseUrl: 'https://ignored.test', locale: 'en' })
    store.update({ apiBaseUrl: 'https://ignored.test' })
    const disk = JSON.parse(await readFile(path, 'utf8'))
    expect(disk.apiBaseUrl).toBe('https://cli.test')
    expect(disk.locale).toBe('en')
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
