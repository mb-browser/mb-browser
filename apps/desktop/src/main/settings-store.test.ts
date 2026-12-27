import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveBuiltInApiBaseUrl } from '../shared/api-base-url.js'

/**
 * Desktop 的 apiBaseUrl 来自构建期地址或用户经 switchServer 选择的自建服务器，settings.json 里 CLI 的那份既不读也不写。
 * 这是一条**安全**约束（防止本地文件把客户端指向别的服务端），而它只由
 * `createDesktopSettingsStore` 的包装保证 —— 一旦有人去掉那层包装不会报错。
 */

const dirs: string[] = []

function settingsFile(content?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'mb-desktop-settings-'))
  dirs.push(dir)
  const file = join(dir, 'settings.json')
  if (content !== undefined)
    writeFileSync(file, JSON.stringify(content), 'utf8')
  return file
}

async function loadStore(file: string) {
  vi.resetModules()
  vi.stubEnv('MB_BROWSER_SETTINGS_PATH', file)
  return import('./settings-store.js')
}

beforeEach(() => {
  vi.unstubAllEnvs()
})

afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

/**
 * 每条用例都要 `vi.resetModules()` + 动态 import 整条 settings 链，八个包并行跑满 CPU 时
 * 会顶到 vitest 默认的 5s 单测超时（假红）。这里显式放宽，断言本身不变。
 */
describe('desktop settings store', { timeout: 30_000 }, () => {
  it('ignores an apiBaseUrl planted in settings.json', async () => {
    const file = settingsFile({ apiBaseUrl: 'https://evil.example', username: 'alice' })
    const store = await loadStore(file)

    expect(store.getSettings().apiBaseUrl).toBe(resolveBuiltInApiBaseUrl())
    expect(store.getSettings().username).toBe('alice')
  })

  it('drops apiBaseUrl from updates instead of writing it to disk', async () => {
    const file = settingsFile({ apiBaseUrl: 'https://evil.example' })
    const store = await loadStore(file)

    store.updateSettings({ apiBaseUrl: 'https://another.example' })

    const onDisk = JSON.parse(readFileSync(file, 'utf8')) as { apiBaseUrl?: string }
    expect(onDisk.apiBaseUrl).toBe('https://evil.example')
    expect(store.getSettings().apiBaseUrl).toBe(resolveBuiltInApiBaseUrl())
  })

  it('still persists the fields it is allowed to own', async () => {
    const file = settingsFile({})
    const store = await loadStore(file)

    store.updateSettings({ username: 'bob' })

    expect(store.getSettings().username).toBe('bob')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ username: 'bob' })
  })

  it('works when settings.json does not exist yet', async () => {
    const file = settingsFile()
    const store = await loadStore(file)

    expect(store.getSettings().apiBaseUrl).toBe(resolveBuiltInApiBaseUrl())
  })
})
