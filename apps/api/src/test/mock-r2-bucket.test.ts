import { describe, expect, it, vi } from 'vitest'
import { createMockR2Bucket } from './mock-r2-bucket.js'

describe('mock R2 bucket fixture', () => {
  it('list returns uploaded and customMetadata', async () => {
    let t = 1_000
    const bucket = createMockR2Bucket({ now: () => new Date(t) })
    await bucket.put('a/1', 'x', { customMetadata: { syncVersion: 'v1' } })
    t = 2_000
    await bucket.put('a/2', 'y')
    const listed = await bucket.list({ prefix: 'a/', include: ['customMetadata'] })
    expect(listed.objects.map(o => [o.key, o.uploaded.getTime(), o.customMetadata])).toEqual([
      ['a/1', 1_000, { syncVersion: 'v1' }],
      ['a/2', 2_000, {}],
    ])
    expect((await bucket.head('a/1'))!.customMetadata).toEqual({ syncVersion: 'v1' })
    expect((await bucket.get('a/1'))!.customMetadata).toEqual({ syncVersion: 'v1' })
  })

  it('supports delimiter, batch delete, setUploaded and failure injection', async () => {
    const bucket = createMockR2Bucket()
    await bucket.put('browsers/b1/x', '1')
    await bucket.put('browsers/b2/y', '1')
    await bucket.put('browsers/root.json', '1')
    const listed = await bucket.list({ prefix: 'browsers/', delimiter: '/' })
    expect(listed.delimitedPrefixes).toEqual(['browsers/b1/', 'browsers/b2/'])
    expect(listed.objects.map(o => o.key)).toEqual(['browsers/root.json'])

    bucket.setUploaded('browsers/b1/x', new Date(0))
    expect((await bucket.head('browsers/b1/x'))!.uploaded.getTime()).toBe(0)

    const undo = bucket.failOn('get', k => k.endsWith('/x'))
    await expect(bucket.get('browsers/b1/x')).rejects.toThrow()
    undo()
    await bucket.delete(['browsers/b1/x', 'browsers/b2/y'])
    expect(bucket.allKeys()).toEqual(['browsers/root.json'])
  })
})

describe('mock R2 conditional put', () => {
  it('If-None-Match: * writes only when absent; etagMatches requires the current etag', async () => {
    const bucket = createMockR2Bucket()
    const absent = () => new Headers({ 'If-None-Match': '*' })
    const first = await bucket.put('k', 'a', { onlyIf: absent() })
    expect(first).not.toBeNull()
    expect(await bucket.put('k', 'b', { onlyIf: absent() })).toBeNull()
    expect(await bucket.put('k', 'c', { onlyIf: { etagMatches: 'stale' } })).toBeNull()
    const second = await bucket.put('k', 'd', { onlyIf: { etagMatches: first!.etag } })
    expect(second).not.toBeNull()
    expect(await (await bucket.get('k'))!.text()).toBe('d')
    expect(await bucket.put('missing', 'x', { onlyIf: { etagMatches: 'any' } })).toBeNull()
  })

  it('R2Conditional etagDoesNotMatch is a literal compare: "*" does not mean "only if absent"', async () => {
    // R2 文档没有承诺 R2Conditional 里的 * 是通配；mock 按字面比较，依赖它的写法会在测试里暴露
    const bucket = createMockR2Bucket()
    await bucket.put('k', 'a')
    expect(await bucket.put('k', 'b', { onlyIf: { etagDoesNotMatch: '*' } })).not.toBeNull()
  })

  it('gatePut lets two writers read the same etag before either commits', async () => {
    const bucket = createMockR2Bucket()
    const base = (await bucket.put('h', '0'))!
    const gate = bucket.gatePut(k => k === 'h')
    const a = bucket.put('h', 'A', { onlyIf: { etagMatches: base.etag } })
    const b = bucket.put('h', 'B', { onlyIf: { etagMatches: base.etag } })
    await vi.waitFor(() => expect(gate.waiting()).toBe(2))
    gate.release()
    const results = await Promise.all([a, b])
    expect(results.filter(r => r !== null)).toHaveLength(1)
  })
})
