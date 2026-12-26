import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { create as tarCreate } from 'tar'
import { buildBrowserManifest } from './browser-manifest.js'
import { createBundleTarGzip, extractBundleTarGzip } from './bundle-tar.js'
import { shouldExcludeBrowserSyncPath } from './exclude-paths.js'

/** bundle 与 manifest 共用同一套排除规则；运行期文件不进同步。 */
const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0))
    await rm(r, { recursive: true, force: true })
})

async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'mb-p27-'))
  roots.push(d)
  return d
}

async function put(root: string, rel: string, body = 'x'): Promise<void> {
  const abs = join(root, rel)
  await mkdir(join(abs, '..'), { recursive: true })
  await writeFile(abs, body)
}

async function listFiles(root: string): Promise<string[]> {
  const out: string[] = []
  async function walk(dir: string) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const abs = join(dir, e.name)
      if (e.isDirectory())
        await walk(abs)
      else
        out.push(relative(root, abs).replace(/\\/g, '/'))
    }
  }
  await walk(root)
  return out.sort()
}

const EXCLUDED = [
  '.proxy-core/config.json',
  '.mb-cookie-quarantine/Cookies',
  '.mb-sync-state.json',
  '.mb-sync-state.json.tmp-1234',
  '.mb-run',
  'Default/Cache/Cache_Data/data_0',
  'Default/Code Cache/js/index',
  'SingletonLock',
  'DevToolsActivePort',
]
const KEPT = ['Default/Preferences', 'Default/Cookies', 'Local State']

describe('sync exclusion', () => {
  it('the exclusion predicate covers runtime files', () => {
    for (const p of EXCLUDED)
      expect(shouldExcludeBrowserSyncPath(p), p).toBe(true)
    for (const p of KEPT)
      expect(shouldExcludeBrowserSyncPath(p), p).toBe(false)
  })

  it('manifest skips .proxy-core and other runtime paths', async () => {
    const dir = await tmp()
    for (const p of [...EXCLUDED, ...KEPT])
      await put(dir, p)
    const manifest = await buildBrowserManifest(dir)
    expect(Object.keys(manifest).sort()).toEqual([...KEPT].sort())
  })

  it('full bundle applies the same exclusion as the manifest', async () => {
    const dir = await tmp()
    for (const p of [...EXCLUDED, ...KEPT])
      await put(dir, p)
    const out = await tmp()
    const tarPath = join(out, 'b.tar.gz')
    await createBundleTarGzip(dir, tarPath)
    const target = join(out, 'extract')
    await extractBundleTarGzip(tarPath, target)
    expect(await listFiles(target)).toEqual([...KEPT].sort())
    expect(Object.keys(await buildBrowserManifest(dir)).sort()).toEqual(await listFiles(target))
  })

  it('extracting an old bundle that still carries excluded paths cleans them up', async () => {
    const src = await tmp()
    for (const p of ['.proxy-core/config.json', '.mb-cookie-quarantine/Cookies', 'Default/Cache/x', ...KEPT])
      await put(src, p)
    const out = await tmp()
    const tarPath = join(out, 'old.tar.gz')
    // 旧客户端：不过滤直接打包
    await tarCreate({ cwd: src, file: tarPath, gzip: true, portable: true }, ['.'])
    const target = join(out, 'extract')
    await extractBundleTarGzip(tarPath, target)
    expect(await listFiles(target)).toEqual([...KEPT].sort())
    await expect(stat(join(target, '.proxy-core'))).rejects.toThrow()
  })
})

describe('streaming bundle upload', () => {
  it('passes a file-backed Blob to the API instead of a buffer read into memory', async () => {
    const { InMemorySyncStore } = await import('../test/in-memory-sync-store.js')
    const { createMockSyncApiClient } = await import('../test/mock-sync-api.js')
    const { uploadBrowserSync } = await import('./version-sync.js')
    const { vi } = await import('vitest')
    const store = new InMemorySyncStore()
    const api = createMockSyncApiClient(store)
    await api.acquireLock({ browserId: 'b1', instanceId: 'i1', ttlSeconds: 600 })
    const dir = await tmp()
    for (const p of [...KEPT, '.proxy-core/config.json'])
      await put(dir, p)
    await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'i1', browserDir: dir, mode: 'full' })
    const data = vi.mocked(api.uploadBundleStaging).mock.calls[0]![2]
    expect(data).toBeInstanceOf(Blob)
    expect((data as Blob).size).toBeGreaterThan(0)
  })
})
