import { describe, expect, it } from 'vitest'
import { r2ObjectStore } from './r2-object-store.js'

/**
 * R2 适配器只做形状翻译；真实 R2 的语义由 Cloudflare 保证，这里只验证翻译本身。
 * 记录下传给 binding 的参数，并模拟 R2 返回值里端口之外的字段。
 */
function fakeR2() {
  const calls: Array<{ op: string, args: unknown[] }> = []
  const r2Object = (key: string) => ({
    key,
    size: 3,
    etag: 'abc',
    httpEtag: '"abc"',
    uploaded: new Date(0),
    version: 'v',
    checksums: {},
    storageClass: 'Standard',
    httpMetadata: { contentType: 'text/plain', cacheControl: 'no-store' },
    customMetadata: { a: '1' },
    writeHttpMetadata: () => {},
  })
  const bucket = {
    put: async (...args: unknown[]) => {
      calls.push({ op: 'put', args })
      return (args[2] as { onlyIf?: unknown } | undefined)?.onlyIf && (args[0] as string).endsWith('taken') ? null : r2Object(args[0] as string)
    },
    get: async (key: string) => ({ ...r2Object(key), body: new Response('abc').body, text: async () => 'abc', json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(3) }),
    head: async (key: string) => r2Object(key),
    delete: async (...args: unknown[]) => {
      calls.push({ op: 'delete', args })
    },
    list: async (...args: unknown[]) => {
      calls.push({ op: 'list', args })
      return { objects: [r2Object('p/1')], delimitedPrefixes: ['p/d/'], truncated: true, cursor: 'next' }
    },
  }
  return { bucket: bucket as unknown as R2Bucket, calls }
}

describe('r2ObjectStore', () => {
  it('maps absent to If-None-Match: * and etagMatches to R2Conditional', async () => {
    const { bucket, calls } = fakeR2()
    const store = r2ObjectStore(bucket)
    await store.put('k', 'x', { onlyIf: { absent: true }, customMetadata: { m: '1' } })
    await store.put('k', 'x', { onlyIf: { etagMatches: 'e1' } })
    await store.put('k', 'x')
    const absent = (calls[0]!.args[2] as { onlyIf: Headers }).onlyIf
    expect(absent).toBeInstanceOf(Headers)
    expect(absent.get('If-None-Match')).toBe('*')
    expect((calls[0]!.args[2] as { customMetadata: unknown }).customMetadata).toEqual({ m: '1' })
    expect((calls[1]!.args[2] as { onlyIf: unknown }).onlyIf).toEqual({ etagMatches: 'e1' })
    expect('onlyIf' in (calls[2]!.args[2] as object)).toBe(false)
  })

  it('returns null when the R2 condition fails', async () => {
    const { bucket } = fakeR2()
    expect(await r2ObjectStore(bucket).put('taken', 'x', { onlyIf: { absent: true } })).toBeNull()
  })

  it('exposes only port fields', async () => {
    const { bucket } = fakeR2()
    const store = r2ObjectStore(bucket)
    const head = await store.head('k')
    expect(head).toEqual({
      key: 'k',
      size: 3,
      etag: 'abc',
      uploaded: new Date(0),
      httpMetadata: { contentType: 'text/plain' },
      customMetadata: { a: '1' },
    })
    expect(await (await store.get('k'))!.text()).toBe('abc')
  })

  it('passes list options through and keeps the cursor only when truncated', async () => {
    const { bucket, calls } = fakeR2()
    const res = await r2ObjectStore(bucket).list({ prefix: 'p/', delimiter: '/', limit: 5, include: ['customMetadata'] })
    expect(calls[0]!.args[0]).toEqual({ prefix: 'p/', delimiter: '/', cursor: undefined, limit: 5, include: ['customMetadata'] })
    expect(res).toMatchObject({ delimitedPrefixes: ['p/d/'], truncated: true, cursor: 'next' })
    expect(res.objects.map(o => o.key)).toEqual(['p/1'])
  })
})
