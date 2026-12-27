import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ObjectStore } from './object-store.js'

/**
 * ADR-025：ObjectStore 契约测试。任何适配器（内置的本地目录、R2，或第三方实现的 S3 等）
 * 在自己的测试文件里调用一次即可：
 *
 *   describeObjectStoreContract('my-s3', async () => ({ store: createMyS3Store(), cleanup }))
 *
 * 每条用例拿到一个空的 store；只用常规 key（字母数字与 `/`、`-`、`.`）。
 */
export interface ObjectStoreFixture {
  store: ObjectStore
  cleanup?: () => Promise<void> | void
}

export interface ObjectStoreContractOptions {
  /** 超过一个分片的大小；真实 S3 / R2 要求非末片至少 5 MiB，内存与本地实现可以用小值。 */
  multipartPartBytes?: number
}

function bytes(size: number, fill: number): Uint8Array {
  return new Uint8Array(size).fill(fill)
}

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks)
        controller.enqueue(new TextEncoder().encode(chunk))
      controller.close()
    },
  })
}

export function describeObjectStoreContract(
  name: string,
  create: () => Promise<ObjectStoreFixture> | ObjectStoreFixture,
  options: ObjectStoreContractOptions = {},
): void {
  const partBytes = options.multipartPartBytes ?? 64 * 1024

  describe(`ObjectStore contract: ${name}`, () => {
    let fixture: ObjectStoreFixture
    let store: ObjectStore

    beforeEach(async () => {
      fixture = await create()
      store = fixture.store
    })
    afterEach(async () => {
      await fixture.cleanup?.()
    })

    describe('read / write', () => {
      it('round-trips body and metadata', async () => {
        const put = await store.put('c/a/state.json', '{"x":1}', {
          httpMetadata: { contentType: 'application/json' },
          customMetadata: { owner: 'u1' },
        })
        expect(put).not.toBeNull()
        expect(put!.key).toBe('c/a/state.json')
        expect(put!.size).toBe(7)
        expect(put!.etag).toMatch(/\S/)
        expect(put!.etag).not.toMatch(/"/)

        const head = await store.head('c/a/state.json')
        expect(head).toMatchObject({ key: 'c/a/state.json', size: 7, etag: put!.etag, customMetadata: { owner: 'u1' } })
        expect(head!.httpMetadata?.contentType).toBe('application/json')
        expect(head!.uploaded).toBeInstanceOf(Date)

        const got = await store.get('c/a/state.json')
        expect(got!.etag).toBe(put!.etag)
        expect(got!.customMetadata).toEqual({ owner: 'u1' })
        expect(await got!.json()).toEqual({ x: 1 })
      })

      it.each([
        ['string', () => 'hello world'],
        ['stream', () => streamOf('hello ', 'world')],
        ['Uint8Array', () => new TextEncoder().encode('hello world')],
        ['ArrayBuffer', () => new TextEncoder().encode('hello world').buffer as ArrayBuffer],
        ['Blob', () => new Blob(['hello world'])],
      ])('accepts a %s body', async (_kind, value) => {
        await store.put('c/body', value())
        expect((await store.head('c/body'))!.size).toBe(11)
        expect(await (await store.get('c/body'))!.text()).toBe('hello world')
      })

      it('streams the body out', async () => {
        const data = bytes(300 * 1024, 7)
        await store.put('c/stream-out', data)
        const got = await store.get('c/stream-out')
        const out = new Uint8Array(await new Response(got!.body).arrayBuffer())
        expect(out.byteLength).toBe(data.byteLength)
        expect(out.every(b => b === 7)).toBe(true)
      })

      it('reads an empty body', async () => {
        await store.put('c/empty', '')
        const got = await store.get('c/empty')
        expect(got!.size).toBe(0)
        expect(await got!.text()).toBe('')
      })

      it('returns null for missing objects and ignores missing keys on delete', async () => {
        expect(await store.get('c/missing')).toBeNull()
        expect(await store.head('c/missing')).toBeNull()
        await store.put('c/del/1', 'x')
        await store.put('c/del/2', 'x')
        await store.delete(['c/del/1', 'c/del/2', 'c/del/3'])
        await store.delete('c/del/4')
        expect(await store.head('c/del/1')).toBeNull()
        expect(await store.head('c/del/2')).toBeNull()
      })

      it('overwrites change the etag', async () => {
        const first = await store.put('c/over', 'v1')
        const second = await store.put('c/over', 'v2-longer')
        expect(second!.etag).not.toBe(first!.etag)
        expect(await (await store.get('c/over'))!.text()).toBe('v2-longer')
      })

      it('keeps keys that are prefixes of each other', async () => {
        await store.put('c/p', '1')
        await store.put('c/p/q', '2')
        expect(await (await store.get('c/p'))!.text()).toBe('1')
        expect(await (await store.get('c/p/q'))!.text()).toBe('2')
        await store.delete('c/p/q')
        expect(await (await store.get('c/p'))!.text()).toBe('1')
      })

      it('a body read after a concurrent overwrite returns the object seen by get', async () => {
        await store.put('c/snap/big', bytes(2 * 1024 * 1024, 1))
        await store.put('c/snap/small', 'old-small')
        const big = await store.get('c/snap/big')
        const small = await store.get('c/snap/small')
        await store.put('c/snap/big', bytes(3 * 1024 * 1024 + 7, 2))
        await store.put('c/snap/small', 'new-small-but-longer')
        const out = new Uint8Array(await new Response(big!.body).arrayBuffer())
        expect(out.byteLength).toBe(2 * 1024 * 1024)
        expect(out.every(b => b === 1)).toBe(true)
        expect(await small!.text()).toBe('old-small')
      })
    })

    describe('conditional writes', () => {
      it('absent creates only when missing', async () => {
        expect(await store.put('c/lock', 'a', { onlyIf: { absent: true } })).not.toBeNull()
        expect(await store.put('c/lock', 'b', { onlyIf: { absent: true } })).toBeNull()
        expect(await (await store.get('c/lock'))!.text()).toBe('a')
      })

      it('etagMatches is compare-and-swap', async () => {
        const first = await store.put('c/cas', 'v1')
        expect(await store.put('c/cas', 'x', { onlyIf: { etagMatches: 'stale' } })).toBeNull()
        const second = await store.put('c/cas', 'v2', { onlyIf: { etagMatches: first!.etag } })
        expect(second).not.toBeNull()
        expect(await store.put('c/cas', 'v3', { onlyIf: { etagMatches: first!.etag } })).toBeNull()
        expect(await (await store.get('c/cas'))!.text()).toBe('v2')
        expect(await store.put('c/cas-missing', 'x', { onlyIf: { etagMatches: 'any' } })).toBeNull()
        expect(await store.head('c/cas-missing')).toBeNull()
      })

      it('concurrent create-only writes: exactly one wins', async () => {
        const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
          store.put('c/race', `w${i}`, { onlyIf: { absent: true } })))
        const winners = results.filter(Boolean)
        expect(winners).toHaveLength(1)
        expect((await store.head('c/race'))!.etag).toBe(winners[0]!.etag)
      })

      it('concurrent CAS from the same etag: exactly one wins', async () => {
        const base = await store.put('c/race-cas', 'base')
        const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
          store.put('c/race-cas', `w${i}`, { onlyIf: { etagMatches: base!.etag } })))
        expect(results.filter(Boolean)).toHaveLength(1)
      })
    })

    describe('list', () => {
      beforeEach(async () => {
        for (const key of ['l/a/1', 'l/a/2', 'l/b/1', 'l/c', 'l/d', 'm/x'])
          await store.put(key, key, { customMetadata: { k: key } })
      })

      it('filters by prefix in lexical order', async () => {
        const res = await store.list({ prefix: 'l/' })
        expect(res.objects.map(o => o.key)).toEqual(['l/a/1', 'l/a/2', 'l/b/1', 'l/c', 'l/d'])
        expect(res.truncated).toBe(false)
        expect(res.objects[0]!.size).toBe(5)
      })

      it('returns customMetadata only when included', async () => {
        const plain = await store.list({ prefix: 'l/a/' })
        expect(plain.objects.every(o => o.customMetadata === undefined || Object.keys(o.customMetadata).length === 0)).toBe(true)
        const withMeta = await store.list({ prefix: 'l/a/', include: ['customMetadata'] })
        expect(withMeta.objects.map(o => o.customMetadata)).toEqual([{ k: 'l/a/1' }, { k: 'l/a/2' }])
      })

      it('folds keys under a delimiter', async () => {
        const res = await store.list({ prefix: 'l/', delimiter: '/' })
        expect(res.delimitedPrefixes).toEqual(['l/a/', 'l/b/'])
        expect(res.objects.map(o => o.key)).toEqual(['l/c', 'l/d'])
      })

      it('pages with cursor', async () => {
        const keys: string[] = []
        let cursor: string | undefined
        for (let i = 0; i < 10; i++) {
          const res = await store.list({ prefix: 'l/', limit: 2, cursor })
          keys.push(...res.objects.map(o => o.key))
          if (!res.truncated)
            break
          expect(res.cursor).toBeTruthy()
          cursor = res.cursor
        }
        expect(keys).toEqual(['l/a/1', 'l/a/2', 'l/b/1', 'l/c', 'l/d'])
      })

      it('matches prefixes that end mid-segment', async () => {
        await store.put('l/apple', 'x')
        const res = await store.list({ prefix: 'l/a' })
        expect(res.objects.map(o => o.key)).toEqual(['l/a/1', 'l/a/2', 'l/apple'])
      })
    })

    describe('multipart upload', () => {
      it('assembles parts and is invisible before complete', async () => {
        const upload = await store.createMultipartUpload('c/big', { customMetadata: { m: '1' }, httpMetadata: { contentType: 'application/gzip' } })
        const p1 = await upload.uploadPart(1, bytes(partBytes, 1))
        const p2 = await upload.uploadPart(2, bytes(partBytes, 2))
        const p3 = await upload.uploadPart(3, bytes(10, 3))
        expect(await store.head('c/big')).toBeNull()
        const done = await upload.complete([p1, p2, p3])
        expect(done.size).toBe(partBytes * 2 + 10)
        const got = await store.get('c/big')
        const out = new Uint8Array(await got!.arrayBuffer())
        expect(out[0]).toBe(1)
        expect(out[partBytes]).toBe(2)
        expect(out[out.byteLength - 1]).toBe(3)
        expect(got!.customMetadata).toEqual({ m: '1' })
        expect(got!.httpMetadata?.contentType).toBe('application/gzip')
      })

      it('abort leaves nothing behind', async () => {
        const upload = await store.createMultipartUpload('c/aborted')
        await upload.uploadPart(1, bytes(partBytes, 1))
        await upload.abort()
        expect(await store.head('c/aborted')).toBeNull()
      })
    })
  })
}
