import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { buildZip, type BrowserExtensionSummary } from '@mb-browser/shared'
import type { ApiClient } from '../api/client.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  EXTENSIONS_SENTINEL,
  materializeBrowserExtensions,
  pruneExtensionCache,
} from './extensions-materialize.js'

function ext(sha256: string, name: string): BrowserExtensionSummary {
  return {
    id: `ext-${name}`,
    browserId: 'browser-1',
    name,
    version: '1.0',
    sha256,
    originalSha256: `orig-${name}`,
    chromiumExtensionId: 'a'.repeat(32),
    sizeBytes: 128,
    createdAt: '2026-11-23T00:00:00Z',
    createdByUserId: null,
    permissions: [],
    optionalPermissions: [],
    hostPermissions: [],
    contentScriptMatches: [],
    riskFlags: [],
  }
}

function packageFor(name: string): Uint8Array {
  return buildZip([
    { name: 'manifest.json', data: new TextEncoder().encode(`{"manifest_version":3,"name":"${name}","version":"1.0"}`) },
    { name: 'content.js', data: new TextEncoder().encode(`// ${name}`) },
  ])
}

describe('materializeBrowserExtensions', () => {
  let cacheRoot: string

  beforeEach(async () => {
    cacheRoot = await mkdtemp(join(tmpdir(), 'mb-ext-cache-'))
  })

  afterEach(async () => {
    await rm(cacheRoot, { recursive: true, force: true })
  })

  function fakeApi(packages: Map<string, Uint8Array>) {
    let downloadCalls = 0
    const api = {
      async listBrowserExtensions() {
        return [...packages.keys()].sort().map(sha => ext(sha, `pkg-${sha.slice(0, 6)}`))
      },
      async requestExtensionDownloadCredentials(_browserId: string, sha256s: string[]) {
        return { mode: 'worker_proxy' as const, objects: Object.fromEntries(sha256s.map(s => [s, { key: '', method: 'GET' as const, url: '', expiresAt: '' }])) }
      },
      async downloadExtensionContent(_browserId: string, sha256: string) {
        downloadCalls++
        return packages.get(sha256)!.slice().buffer
      },
    }
    return { api: api as unknown as ApiClient, calls: () => downloadCalls }
  }

  async function realSha(bytes: Uint8Array): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
  }

  it('concurrent materialize of the same sha downloads once', async () => {
    const bytes = packageFor('conc')
    const sha = await realSha(bytes)
    const { api, calls } = fakeApi(new Map([[sha, bytes]]))
    const [a, b] = await Promise.all([
      materializeBrowserExtensions({ api, browserId: 'b1', cacheRoot }),
      materializeBrowserExtensions({ api, browserId: 'b2', cacheRoot }),
    ])
    expect(a).toEqual(b)
    expect(calls()).toBe(1)
    expect(await readFile(join(cacheRoot, sha, EXTENSIONS_SENTINEL), 'utf8')).toBe(sha)
  })

  it('reuses a directory completed by another process instead of deleting it', async () => {
    const bytes = packageFor('race')
    const sha = await realSha(bytes)
    const dir = join(cacheRoot, sha)
    const api = {
      async listBrowserExtensions() {
        return [ext(sha, 'race')]
      },
      async requestExtensionDownloadCredentials(_b: string, sha256s: string[]) {
        return { mode: 'worker_proxy' as const, objects: Object.fromEntries(sha256s.map(s => [s, { key: '', method: 'GET' as const, url: '', expiresAt: '' }])) }
      },
      async downloadExtensionContent() {
        // 模拟另一个进程（如另一个 Browser 正在使用）在我们下载期间完成了物化
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'manifest.json'), '{}')
        await writeFile(join(dir, 'in-use.marker'), 'x')
        await writeFile(join(dir, EXTENSIONS_SENTINEL), sha)
        return bytes.slice().buffer
      },
    } as unknown as ApiClient
    await materializeBrowserExtensions({ api, browserId: 'b1', cacheRoot })
    // 已完整的目录不能被 rm 重建（正在运行的浏览器可能正读取它）
    expect(await readFile(join(dir, 'in-use.marker'), 'utf8')).toBe('x')
  })

  it('returns empty list without touching credentials when no extensions', async () => {
    const { api, calls } = fakeApi(new Map())
    const dirs = await materializeBrowserExtensions({ api, browserId: 'b1', cacheRoot })
    expect(dirs).toEqual([])
    expect(calls()).toBe(0)
  })

  it('unpacks packages to cache dirs with sentinel and manifest', async () => {
    const pkgA = packageFor('A')
    const pkgB = packageFor('B')
    const map = new Map<string, Uint8Array>()
    map.set(await realSha(pkgA), pkgA)
    map.set(await realSha(pkgB), pkgB)
    const { api } = fakeApi(map)

    const dirs = await materializeBrowserExtensions({ api, browserId: 'b1', cacheRoot })
    expect(dirs).toHaveLength(2)
    expect(dirs).toEqual([...dirs].sort())

    const content = await readFile(join(dirs[0]!, 'content.js'), 'utf8')
    expect(content).toMatch(/^\/\/ [AB]$/)
    await stat(join(dirs[0]!, 'manifest.json'))
    expect(await readFile(join(dirs[0]!, EXTENSIONS_SENTINEL), 'utf8')).toBe(basename(dirs[0]!))
  })

  it('skips redownload on second run via sentinel cache', async () => {
    const pkg = packageFor('A')
    const map = new Map([[await realSha(pkg), pkg]])
    const { api, calls } = fakeApi(map)

    const first = await materializeBrowserExtensions({ api, browserId: 'b1', cacheRoot })
    const callsAfterFirst = calls()
    const second = await materializeBrowserExtensions({ api, browserId: 'b1', cacheRoot })
    expect(second).toEqual(first)
    expect(calls()).toBe(callsAfterFirst)
  })

  it('fails when downloaded package hash does not match registry', async () => {
    const pkg = packageFor('A')
    const wrongSha = 'f'.repeat(64)
    const map = new Map([[wrongSha, pkg]])
    const { api } = fakeApi(map)

    await expect(
      materializeBrowserExtensions({ api, browserId: 'b1', cacheRoot }),
    ).rejects.toThrow(/sha256 mismatch/)
  })

  it('republishes atomically: corrupted re-pack leaves no partial dir', async () => {
    const good = packageFor('A')
    const goodMap = new Map([[await realSha(good), good]])
    const goodApi = fakeApi(goodMap)
    const dirs = await materializeBrowserExtensions({ api: goodApi.api, browserId: 'b1', cacheRoot })
    const sentinelDir = dirs[0]!

    // 模拟内容损坏：删除哨兵后下载错误哈希内容应报错，但原目录不被破坏
    await rm(join(sentinelDir, EXTENSIONS_SENTINEL))
    const broken = packageFor('A')
    broken[35] = broken[35]! ^ 0xFF
    const badMap = new Map([[await realSha(good), broken]])
    const badApi = fakeApi(badMap)
    await expect(
      materializeBrowserExtensions({ api: badApi.api, browserId: 'b1', cacheRoot }),
    ).rejects.toThrow(/sha256 mismatch/)
    // 失败发生在写盘之前（先验哈希后解包），旧目录文件仍在
    await stat(join(sentinelDir, 'manifest.json'))
  })

  it('touches cache-hit dirs and never prunes the in-use set', async () => {
    const pkg = packageFor('A')
    const sha = await realSha(pkg)
    const { api, calls } = fakeApi(new Map([[sha, pkg]]))

    const dirs = await materializeBrowserExtensions({ api, browserId: 'b1', cacheRoot })
    const dir = dirs[0]!
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
    await utimes(dir, old, old)

    const again = await materializeBrowserExtensions({ api, browserId: 'b1', cacheRoot })
    expect(again).toEqual(dirs)
    expect(calls()).toBe(1) // 缓存命中，未重新下载
    const info = await stat(dir)
    expect(info.mtimeMs).toBeGreaterThan(old.getTime() + 60_000)
  })
})

describe('pruneExtensionCache', () => {
  const DAY = 24 * 60 * 60 * 1000
  let cacheRoot: string

  beforeEach(async () => {
    cacheRoot = await mkdtemp(join(tmpdir(), 'mb-ext-prune-'))
  })

  afterEach(async () => {
    await rm(cacheRoot, { recursive: true, force: true })
  })

  async function makeDir(name: string, ageMs: number): Promise<string> {
    const dir = join(cacheRoot, name)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'manifest.json'), '{}')
    await writeFile(join(dir, EXTENSIONS_SENTINEL), name, 'utf8')
    const at = new Date(Date.now() - ageMs)
    await utimes(dir, at, at)
    return dir
  }

  it('removes stale sha dirs and tmp leftovers, keeps fresh / foreign / keepDirs', async () => {
    const shaOld = 'a'.repeat(64)
    const shaFresh = 'b'.repeat(64)
    const tmpOld = `${'c'.repeat(64)}.tmp-deadbeef`
    const keep = await makeDir(shaOld, 40 * DAY)
    await makeDir(shaFresh, 0)
    await makeDir(tmpOld, 2 * 60 * 60 * 1000)
    await makeDir('notes', 40 * DAY)

    const first = await pruneExtensionCache(cacheRoot, { keepDirs: [keep] })
    expect(first.removed).toEqual([tmpOld])

    const second = await pruneExtensionCache(cacheRoot)
    expect(second.removed).toEqual([shaOld])
    await stat(join(cacheRoot, shaFresh, 'manifest.json'))
    await stat(join(cacheRoot, 'notes', 'manifest.json'))
  })

  it('is a no-op on a missing cache root', async () => {
    const result = await pruneExtensionCache(join(cacheRoot, 'does-not-exist'))
    expect(result.removed).toEqual([])
  })
})
