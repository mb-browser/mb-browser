import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeObjectStoreContract } from '@mb-browser/api/object-store-contract'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createFsObjectStore, type FsObjectStore, InvalidObjectKeyError } from './fs-object-store.js'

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
})
