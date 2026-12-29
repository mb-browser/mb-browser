import { mkdirSync, mkdtempSync, readdirSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeObjectStoreContract } from '@mb-browser/api/object-store-contract'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CorruptedObjectError, createFsObjectStore, type FsObjectStore, InvalidObjectKeyError } from './fs-object-store.js'

function tempStore() {
  const root = mkdtempSync(join(tmpdir(), 'mb-fs-store-'))
  return { root, store: createFsObjectStore(root), cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

// 端口语义：与内存 mock、R2 适配器跑同一套契约
describeObjectStoreContract('local directory', () => tempStore())

// 以下只覆盖本地目录实现特有的行为
describe('fs object store specifics', () => {
  let fixture: ReturnType<typeof tempStore>
  let store: FsObjectStore

  beforeEach(() => {
    fixture = tempStore()
    store = fixture.store
  })
  afterEach(() => fixture.cleanup())

  it.each(['', '../x', 'a/../b', 'a//b', '/a', 'a/', '.mbobj', 'a/.mbtmp', 'a\\b'])('rejects unsafe key %j', async (key) => {
    await expect(store.put(key, 'x')).rejects.toBeInstanceOf(InvalidObjectKeyError)
  })

  it('large bodies are single-use', async () => {
    await store.put('once', new Uint8Array(2 * 1024 * 1024))
    const got = await store.get('once')
    await got!.arrayBuffer()
    await expect(got!.arrayBuffer()).rejects.toThrow(/already been used/)
  })

  it('rejects uneven non-trailing multipart parts', async () => {
    const upload = await store.createMultipartUpload('bad')
    const parts = [await upload.uploadPart(1, 'a'), await upload.uploadPart(2, 'bcd'), await upload.uploadPart(3, 'e')]
    await expect(upload.complete(parts)).rejects.toThrow(/same length/)
    await upload.abort()
    expect(await store.head('bad')).toBeNull()
  })

  it('prunes empty directories after delete and leaves no temp files', async () => {
    await store.put('deep/a/b/c', 'x')
    await store.put('deep/keep', 'y')
    await store.delete('deep/a/b/c')
    expect(readdirSync(join(fixture.root, 'objects', 'deep')).sort()).toEqual(['keep'])
    expect(readdirSync(join(fixture.root, '.tmp'))).toEqual([])
  })

  const dataFiles = (key: string) => readdirSync(join(fixture.root, 'objects', ...key.split('/'))).filter(n => n.startsWith('.mbdata-'))

  it('keeps one immutable body file per object and drops the old one on overwrite', async () => {
    await store.put('v/k', 'first')
    const [first] = dataFiles('v/k')
    await store.put('v/k', 'second')
    const after = dataFiles('v/k')
    expect(after).toHaveLength(1)
    expect(after[0]).not.toBe(first)
    expect(await (await store.get('v/k'))!.text()).toBe('second')
  })

  // Windows 不允许删除/替换打开中的文件：正文永不替换，删除对象时读者照样读完
  it('a body being read survives a delete of the object', async () => {
    await store.put('d/big', new Uint8Array(2 * 1024 * 1024).fill(7))
    const got = await store.get('d/big')
    await store.delete('d/big')
    expect(await store.get('d/big')).toBeNull()
    const out = new Uint8Array(await new Response(got!.body).arrayBuffer())
    expect(out.byteLength).toBe(2 * 1024 * 1024)
    expect(out.every(b => b === 7)).toBe(true)
  })

  it('sweep removes body files no pointer refers to', async () => {
    await store.put('s/live', 'live')
    await store.put('s/gone', 'gone')
    // 模拟 Windows 上当时删不掉、遗留下来的正文
    writeFileSync(join(fixture.root, 'objects', 's', 'live', '.mbdata-stale'), 'old')
    writeFileSync(join(fixture.root, 'objects', 's', 'gone', '.mbdata-stale'), 'old')
    rmSync(join(fixture.root, 'objects', 's', 'gone', '.mbobj'))
    await store.sweep()
    expect(dataFiles('s/live')).toHaveLength(1)
    expect(await (await store.get('s/live'))!.text()).toBe('live')
    expect(readdirSync(join(fixture.root, 'objects', 's'))).toEqual(['live'])
  })

  // 断电截断的正文：报错，不能悄悄返回残缺 / 全 0 的数据
  it('refuses to serve a truncated body', async () => {
    await store.put('c/small', 'hello world')
    await store.put('c/big', new Uint8Array(2 * 1024 * 1024).fill(1))
    for (const key of ['c/small', 'c/big']) {
      const [file] = dataFiles(key)
      truncateSync(join(fixture.root, 'objects', ...key.split('/'), file!), 3)
      await expect(store.get(key)).rejects.toBeInstanceOf(CorruptedObjectError)
    }
  })

  it('reports a damaged pointer and recovers on the next unconditional put', async () => {
    await store.put('c/ptr', 'v1')
    const head = await store.head('c/ptr')
    writeFileSync(join(fixture.root, 'objects', 'c', 'ptr', '.mbobj'), '')
    await expect(store.get('c/ptr')).rejects.toBeInstanceOf(CorruptedObjectError)
    // 条件写读不到当前状态：失败且不留下临时文件
    await expect(store.put('c/ptr', 'v2', { onlyIf: { etagMatches: head!.etag } })).rejects.toBeInstanceOf(CorruptedObjectError)
    expect(readdirSync(join(fixture.root, '.tmp'))).toEqual([])
    await store.put('c/ptr', 'v3')
    expect(await (await store.get('c/ptr'))!.text()).toBe('v3')
  })

  it('a failed conditional put leaves no temp files', async () => {
    await store.put('c/cas', 'v1')
    expect(await store.put('c/cas', 'v2', { onlyIf: { absent: true } })).toBeNull()
    expect(readdirSync(join(fixture.root, '.tmp'))).toEqual([])
  })

  it('sweep removes stale temp files and abandoned multipart uploads, keeping recent ones', async () => {
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    mkdirSync(join(fixture.root, '.tmp'), { recursive: true })
    writeFileSync(join(fixture.root, '.tmp', 'old'), 'x')
    writeFileSync(join(fixture.root, '.tmp', 'fresh'), 'x')
    utimesSync(join(fixture.root, '.tmp', 'old'), old, old)
    mkdirSync(join(fixture.root, '.multipart', 'old-upload'), { recursive: true })
    mkdirSync(join(fixture.root, '.multipart', 'live-upload'), { recursive: true })
    utimesSync(join(fixture.root, '.multipart', 'old-upload'), old, old)
    await store.sweep()
    expect(readdirSync(join(fixture.root, '.tmp'))).toEqual(['fresh'])
    expect(readdirSync(join(fixture.root, '.multipart'))).toEqual(['live-upload'])
  })
})

describe('fs object store delimiter listing', () => {
  let fixture: ReturnType<typeof tempStore>
  beforeEach(() => {
    fixture = tempStore()
  })
  afterEach(() => fixture.cleanup())

  /** 参照实现：拿到全部 key 后按 "/" 折叠，与 R2 / S3 的语义一致。 */
  function expected(keys: string[], prefix: string): string[] {
    const out = new Set<string>()
    for (const key of keys.filter(k => k.startsWith(prefix))) {
      const idx = key.slice(prefix.length).indexOf('/')
      out.add(idx >= 0 ? key.slice(0, prefix.length + idx + 1) : key)
    }
    return [...out].sort()
  }

  async function listAll(prefix: string, limit: number): Promise<string[]> {
    const seen: string[] = []
    let cursor: string | undefined
    for (;;) {
      const page = await fixture.store.list({ prefix, delimiter: '/', limit, cursor })
      seen.push(...page.objects.map(o => o.key), ...page.delimitedPrefixes)
      expect(page.objects.length + page.delimitedPrefixes.length).toBeLessThanOrEqual(limit)
      if (!page.truncated)
        return seen.sort()
      cursor = page.cursor
    }
  }

  it('matches full-walk folding, including keys that are both an object and a prefix', async () => {
    const keys = [
      'b/a', // 既是对象，又是 b/a/ 前缀
      'b/a/x',
      'b/a-b', // '-' 排在 '/' 前面，与 b/a/ 交错
      'b/a.c',
      'b/a0',
      'b/z/deep/er/obj',
      'b/top',
      'c/other',
    ]
    for (const key of keys)
      await fixture.store.put(key, key)
    // 没有对象的空目录不算前缀
    mkdirSync(join(fixture.root, 'objects', 'b', 'empty', 'nested'), { recursive: true })
    for (const prefix of ['', 'b/', 'b/a', 'b/z/', 'missing/'])
      for (const limit of [1, 2, 3, 1000])
        expect(await listAll(prefix, limit), `prefix=${prefix} limit=${limit}`).toEqual(expected(keys, prefix))
  })
})
