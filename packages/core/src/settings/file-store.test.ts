import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createFileSettingsStoreSync,
  createMemorySettingsStore,
  mergeAppSettings,
} from './file-store.js'
import { DEFAULT_APP_SETTINGS } from './types.js'

describe('createMemorySettingsStore', () => {
  it('merges partial updates', () => {
    const store = createMemorySettingsStore()
    expect(store.get()).toEqual(DEFAULT_APP_SETTINGS)

    store.update({ apiBaseUrl: 'https://api.example.com' })
    expect(store.get().apiBaseUrl).toBe('https://api.example.com')
    expect(store.get().accessToken).toBeUndefined()
  })

  it('clears optional fields when explicitly set to undefined', () => {
    const store = createMemorySettingsStore({
      accessToken: 'tok',
      refreshToken: 'ref',
      username: 'alice',
    })
    store.update({
      accessToken: undefined,
      refreshToken: undefined,
      accessTokenExpiresAt: undefined,
    })
    expect(store.get().accessToken).toBeUndefined()
    expect(store.get().refreshToken).toBeUndefined()
    expect(store.get().username).toBe('alice')
  })
})

describe('mergeAppSettings', () => {
  it('preserves username when clearing tokens', () => {
    const next = mergeAppSettings(
      { ...DEFAULT_APP_SETTINGS, accessToken: 'tok', username: 'bob' },
      { accessToken: undefined },
    )
    expect(next.accessToken).toBeUndefined()
    expect(next.username).toBe('bob')
  })

  it('preserves locale when updating other fields', () => {
    const next = mergeAppSettings(
      { ...DEFAULT_APP_SETTINGS, locale: 'en' },
      { apiBaseUrl: 'https://api.example.com' },
    )
    expect(next.locale).toBe('en')
  })
})

describe('createFileSettingsStoreSync', () => {
  it('reload picks up tokens another process wrote', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-settings-'))
    const filePath = join(dir, 'settings.json')
    const a = createFileSettingsStoreSync(filePath)
    a.update({ refreshToken: 'refresh-old' })
    const b = createFileSettingsStoreSync(filePath)
    b.update({ refreshToken: 'refresh-new' })
    expect(a.get().refreshToken).toBe('refresh-old')
    expect(a.reload!().refreshToken).toBe('refresh-new')
    expect(a.get().refreshToken).toBe('refresh-new')
  })

  it('persists updates to disk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-settings-'))
    const filePath = join(dir, 'settings.json')
    const store = createFileSettingsStoreSync(filePath)

    store.update({ apiBaseUrl: 'https://api.example.com', username: 'carol' })
    const raw = await readFile(filePath, 'utf8')
    expect(JSON.parse(raw)).toMatchObject({
      apiBaseUrl: 'https://api.example.com',
      username: 'carol',
    })
    expect(store.get().apiBaseUrl).toBe('https://api.example.com')
  })

  it('keeps locale when later updates omit it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-settings-'))
    const filePath = join(dir, 'settings.json')
    const store = createFileSettingsStoreSync(filePath)

    store.update({ locale: 'en' })
    store.update({ apiBaseUrl: 'https://api.example.com' })

    expect(store.get().locale).toBe('en')
    expect(JSON.parse(await readFile(filePath, 'utf8')).locale).toBe('en')
  })

  it('persists localeSource and clears it when explicitly undefined', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-settings-'))
    const filePath = join(dir, 'settings.json')
    const store = createFileSettingsStoreSync(filePath)

    store.update({ locale: 'zh', localeSource: 'user' })
    expect(JSON.parse(await readFile(filePath, 'utf8')).localeSource).toBe('user')

    store.update({ localeSource: undefined })
    expect(store.get().locale).toBe('zh')
    expect(JSON.parse(await readFile(filePath, 'utf8')).localeSource).toBeUndefined()
  })

  it('keeps unknown fields written by other versions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-settings-'))
    const filePath = join(dir, 'settings.json')
    await writeFile(filePath, JSON.stringify({
      apiBaseUrl: 'https://api.example.com',
      machineId: 'machine-1',
      futureField: 'keep-me',
    }), 'utf8')

    const store = createFileSettingsStoreSync(filePath)
    store.update({ locale: 'en', localeSource: 'system' })

    expect(JSON.parse(await readFile(filePath, 'utf8'))).toMatchObject({
      futureField: 'keep-me',
      locale: 'en',
      localeSource: 'system',
    })
  })
})
