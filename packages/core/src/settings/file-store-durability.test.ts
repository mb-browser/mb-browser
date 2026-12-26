import { readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createFileSettingsStoreSync, loadFileSettings, persistFileSettings } from './file-store.js'
import { resolveMachineId } from './machine-id.js'
import { loadLocalSyncState, saveLocalSyncState } from '../sync/local-sync-state.js'
import { writeFileAtomic } from '../fs/atomic-write.js'

/** 本地状态文件原子写、权限、损坏保留现场、machineId 独立保存、写前合并。 */
const IS_WIN = process.platform === 'win32'
const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0))
    await rm(r, { recursive: true, force: true })
})

async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'mb-p28-'))
  roots.push(d)
  return d
}

const modeOf = async (p: string) => (await stat(p)).mode & 0o777

describe('writeFileAtomic', () => {
  it('writes via a temp file and leaves no temp files behind', async () => {
    const dir = await tmp()
    const target = join(dir, 'a.json')
    await writeFileAtomic(target, '{"a":1}\n', { mode: 0o600 })
    expect(await readFile(target, 'utf8')).toBe('{"a":1}\n')
    expect(await readdir(dir)).toEqual(['a.json'])
    if (!IS_WIN)
      expect(await modeOf(target)).toBe(0o600)
  })

  it('concurrent writes never produce a truncated file', async () => {
    const dir = await tmp()
    const target = join(dir, 'c.json')
    const big = (i: number) => JSON.stringify({ i, pad: 'x'.repeat(200_000) })
    await Promise.all(Array.from({ length: 20 }, (_, i) => writeFileAtomic(target, big(i))))
    const parsed = JSON.parse(await readFile(target, 'utf8'))
    expect(parsed.pad.length).toBe(200_000)
    expect((await readdir(dir)).filter(n => n !== 'c.json')).toEqual([])
  })
})

describe('settings.json durability', () => {
  it.skipIf(IS_WIN)('writes settings 0600 inside a 0700 directory', async () => {
    const dir = join(await tmp(), 'cfg')
    const path = join(dir, 'settings.json')
    const store = createFileSettingsStoreSync(path)
    store.update({ accessToken: 'secret' })
    expect(await modeOf(path)).toBe(0o600)
    expect(await modeOf(dir)).toBe(0o700)
  })

  it.skipIf(IS_WIN)('tightens an existing world-readable settings file on load', async () => {
    const dir = join(await tmp(), 'cfg')
    await mkdir(dir, { recursive: true, mode: 0o755 })
    await chmod(dir, 0o755)
    const path = join(dir, 'settings.json')
    await writeFile(path, JSON.stringify({ accessToken: 't' }))
    await chmod(path, 0o644)
    createFileSettingsStoreSync(path)
    expect(await modeOf(path)).toBe(0o600)
    expect(await modeOf(dir)).toBe(0o700)
    await chmod(path, 0o644)
    await loadFileSettings(path)
    expect(await modeOf(path)).toBe(0o600)
  })

  it('a truncated settings file is kept as *.corrupt-<ts> and machineId survives', async () => {
    const dir = await tmp()
    const path = join(dir, 'settings.json')
    const store = createFileSettingsStoreSync(path)
    const machineId = resolveMachineId(store)
    store.update({ accessToken: 'tok' })
    // 模拟写到一半崩溃
    const full = await readFile(path, 'utf8')
    await writeFile(path, full.slice(0, Math.floor(full.length / 2)))

    const reopened = createFileSettingsStoreSync(path)
    expect(reopened.get().accessToken).toBeUndefined()
    expect(resolveMachineId(reopened)).toBe(machineId)
    const names = await readdir(dir)
    const backup = names.find(n => n.startsWith('settings.json.corrupt-'))
    expect(backup).toBeDefined()
    expect(await readFile(join(dir, backup!), 'utf8')).toBe(full.slice(0, Math.floor(full.length / 2)))
  })

  it('async load also preserves a corrupt file and restores machineId', async () => {
    const dir = await tmp()
    const path = join(dir, 'settings.json')
    await persistFileSettings({ machineId: 'm-123' }, path)
    await writeFile(path, '{"machineId": "m-1')
    const loaded = await loadFileSettings(path)
    expect(loaded.machineId).toBe('m-123')
    expect((await readdir(dir)).some(n => n.startsWith('settings.json.corrupt-'))).toBe(true)
  })

  it('re-reads the file and merges before writing (Desktop and CLI writing the same file)', async () => {
    const dir = await tmp()
    const path = join(dir, 'settings.json')
    const desktop = createFileSettingsStoreSync(path)
    desktop.update({ apiBaseUrl: 'https://api.example.com' })
    // 另一个进程（CLI）写入了登录态
    await persistFileSettings({ accessToken: 'from-cli', username: 'alice' }, path)
    // Desktop 用旧的内存缓存写另一字段，不得覆盖 CLI 的登录态
    desktop.update({ locale: 'en' })
    const onDisk = JSON.parse(await readFile(path, 'utf8'))
    expect(onDisk).toMatchObject({ accessToken: 'from-cli', username: 'alice', locale: 'en', apiBaseUrl: 'https://api.example.com' })
  })

  it('concurrent persists leave valid JSON', async () => {
    const dir = await tmp()
    const path = join(dir, 'settings.json')
    await Promise.all(Array.from({ length: 10 }, (_, i) => persistFileSettings({ username: `u${i}` }, path)))
    expect(() => JSON.parse(readFileSync(path, 'utf8'))).not.toThrow()
  })
})

describe('update() when the file vanished or broke underneath us', () => {
  it('file deleted externally: update merges over the in-memory copy, not defaults', async () => {
    const dir = await tmp()
    const file = join(dir, 'settings.json')
    const store = createFileSettingsStoreSync(file)
    store.update({ apiBaseUrl: 'https://api.example.com', machineId: 'machine-1', accessToken: 'tok', username: 'alice' })
    await rm(file, { force: true })

    const next = store.update({ launchAtLogin: true })
    expect(next).toMatchObject({ apiBaseUrl: 'https://api.example.com', accessToken: 'tok', username: 'alice', launchAtLogin: true })
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ apiBaseUrl: 'https://api.example.com', accessToken: 'tok', launchAtLogin: true })
  })

  it('file corrupted externally: update keeps the in-memory copy and still preserves the corrupt file', async () => {
    const dir = await tmp()
    const file = join(dir, 'settings.json')
    const store = createFileSettingsStoreSync(file)
    store.update({ apiBaseUrl: 'https://api.example.com', machineId: 'machine-1', accessToken: 'tok' })
    await writeFile(file, '{"apiBaseUrl": "https://api.exa')

    const next = store.update({ launchAtLogin: true })
    expect(next).toMatchObject({ apiBaseUrl: 'https://api.example.com', accessToken: 'tok', launchAtLogin: true })
    expect((await readdir(dir)).some(name => name.startsWith('settings.json.corrupt-'))).toBe(true)
  })

  it('a readable file still wins over the in-memory copy (another process wrote it)', async () => {
    const dir = await tmp()
    const file = join(dir, 'settings.json')
    const store = createFileSettingsStoreSync(file)
    store.update({ apiBaseUrl: 'https://api.example.com', machineId: 'machine-1', accessToken: 'tok' })
    await writeFile(file, JSON.stringify({ apiBaseUrl: 'https://other.example.com', machineId: 'machine-1' }))

    const next = store.update({ launchAtLogin: true })
    expect(next.apiBaseUrl).toBe('https://other.example.com')
    expect(next.accessToken).toBeUndefined()
  })
})

describe('local sync state durability', () => {
  it('concurrent saves leave a parseable state and no temp files', async () => {
    const dir = await tmp()
    const state = (i: number) => ({ browserId: 'b', version: `v${i}`, files: Object.fromEntries(Array.from({ length: 500 }, (_, k) => [`f${k}`, { hash: `${i}`.padStart(64, '0'), size: k, mtimeMs: 0 }])) })
    await Promise.all(Array.from({ length: 10 }, (_, i) => saveLocalSyncState(dir, state(i) as never)))
    const loaded = await loadLocalSyncState(dir)
    expect(loaded).not.toBeNull()
    expect(Object.keys(loaded!.files)).toHaveLength(500)
    expect(await readdir(dir)).toEqual(['.mb-sync-state.json'])
  })
})
