import { createHash, randomBytes } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { BrowserSyncVersion } from '@mb-browser/shared'
import { createMockObjectStore } from '../test/mock-object-store.js'
import { materializeBundleFromVersion } from './sync-materialize.js'
import { bundleKey, manifestKey, syncObjectKey, writeSyncHead } from './sync-keys.js'
import { buildBrowserSyncStatus } from './sync-status.js'

const B = 'b-mat'
const VID = '44444444-4444-4444-8444-444444444444'
const sha = (s: string) => createHash('sha256').update(s).digest('hex')

/**
 * 运行时自身的流式能力：把 8 MiB 压进 CompressionStream，看峰值多占了多少 ArrayBuffer。
 * Node 22 的实现会把输入 chunk 整份留在内存里（Node 22.23 上 8 MiB 输入 ≈ 8 MiB 峰值，
 * Node 24.22 约 0.5 MiB），此时 arrayBuffers 读数反映的是运行时而非物化实现本身。
 */
async function compressionRetention(gc: () => void): Promise<number> {
  const CHUNK = 64 * 1024
  const CHUNKS = 128
  gc()
  const base = process.memoryUsage().arrayBuffers
  let sent = 0
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= CHUNKS) {
        controller.close()
        return
      }
      controller.enqueue(new Uint8Array(CHUNK).fill((sent++ % 250) + 1))
    },
  })
  const reader = source.pipeThrough(new CompressionStream('gzip')).getReader()
  let peak = 0
  for (;;) {
    const { done } = await reader.read()
    if (done)
      break
    gc()
    peak = Math.max(peak, process.memoryUsage().arrayBuffers - base)
  }
  return peak
}

function version(files: Record<string, string>): BrowserSyncVersion {
  return {
    version: VID,
    parentVersion: null,
    type: 'delta',
    browserId: B,
    lastFullVersion: VID,
    lastFullAt: null,
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 1,
    uploadedBytes: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    files: Object.fromEntries(Object.entries(files).map(([p, body]) => [p, { hash: sha(body), size: body.length }])),
    deleted: [],
  }
}

/** 物化只在 head 仍是该版本时写 bundle，用例先把 head 指过去。 */
async function bucketWithHead(versionId = VID) {
  const bucket = createMockObjectStore()
  await writeSyncHead(bucket, {
    browserId: B,
    version: versionId,
    type: 'delta',
    lastFullVersion: versionId,
    lastFullAt: null,
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  return bucket
}

async function untar(gz: Uint8Array): Promise<Map<string, Buffer>> {
  const { gunzipSync } = await import('node:zlib')
  const { Parser } = await import('tar')
  const out = new Map<string, Buffer>()
  await new Promise<void>((resolve, reject) => {
    const parser = new Parser({
      onReadEntry: (entry) => {
        const chunks: Buffer[] = []
        entry.on('data', (c: Buffer) => chunks.push(c))
        entry.on('end', () => out.set(entry.path, Buffer.concat(chunks)))
      },
    })
    parser.on('end', () => resolve())
    parser.on('error', reject)
    parser.end(gunzipSync(gz))
  })
  return out
}

describe('materializeBundleFromVersion', () => {
  it('fails with object_missing and leaves the existing bundle and manifest untouched', async () => {
    const bucket = await bucketWithHead()
    await bucket.put(bundleKey(B), 'previous-bundle')
    await bucket.put(syncObjectKey(B, sha('a')), 'a')
    const result = await materializeBundleFromVersion(bucket, B, version({ 'A': 'a', 'Missing': 'zzz' }))
    expect(result).toMatchObject({ ok: false, reason: 'object_missing', missingCount: 1 })
    expect(await (await bucket.get(bundleKey(B)))!.text()).toBe('previous-bundle')
    expect(await bucket.head(manifestKey(B))).toBeNull()
    // 半成品不留在暂存前缀里
    expect(bucket.allKeys(`browsers/${B}/bundle-staging/`)).toEqual([])
  })

  it('tags the bundle with the version it was built from', async () => {
    const bucket = await bucketWithHead()
    await bucket.put(syncObjectKey(B, sha('a')), 'a')
    const result = await materializeBundleFromVersion(bucket, B, version({ A: 'a' }))
    expect(result.ok).toBe(true)
    expect((await bucket.head(bundleKey(B)))!.customMetadata).toEqual({ syncVersion: VID })
  })

  it('reports too_large separately', async () => {
    const bucket = createMockObjectStore()
    const v = version({ A: 'a' })
    v.files.A!.size = 500 * 1024 * 1024
    expect(await materializeBundleFromVersion(bucket, B, v)).toMatchObject({ ok: false, reason: 'too_large' })
  })
})

describe('materialize only writes the bundle of the current head', () => {
  it('head already points at another version → superseded, bundle untouched, no alert-worthy failure', async () => {
    const bucket = await bucketWithHead('55555555-5555-4555-8555-555555555555')
    await bucket.put(bundleKey(B), 'restored', { customMetadata: { syncVersion: '55555555-5555-4555-8555-555555555555' } })
    await bucket.put(syncObjectKey(B, sha('a')), 'a')
    const result = await materializeBundleFromVersion(bucket, B, version({ A: 'a' }))
    expect(result).toMatchObject({ ok: false, reason: 'superseded' })
    expect(await (await bucket.get(bundleKey(B)))!.text()).toBe('restored')
  })

  it('head moves while objects are being read → superseded, the newer bundle survives', async () => {
    const bucket = await bucketWithHead()
    await bucket.put(syncObjectKey(B, sha('a')), 'a')
    const gate = bucket.gateGet(key => key.includes('/sync/objects/'))
    const pending = materializeBundleFromVersion(bucket, B, version({ A: 'a' }))
    await vi.waitFor(() => expect(gate.waiting()).toBe(1))
    const newer = '66666666-6666-4666-8666-666666666666'
    await writeSyncHead(bucket, { browserId: B, version: newer, type: 'full', lastFullVersion: newer, lastFullAt: null, deltaBytesSinceLastFull: 0, deltaCountSinceLastFull: 0, updatedAt: '2026-01-02T00:00:00.000Z' })
    await bucket.put(bundleKey(B), 'newer', { customMetadata: { syncVersion: newer } })
    gate.release()
    expect(await pending).toMatchObject({ ok: false, reason: 'superseded' })
    const bundle = (await bucket.get(bundleKey(B)))!
    expect(await bundle.text()).toBe('newer')
    expect(bundle.customMetadata?.syncVersion).toBe(newer)
    expect(bucket.allKeys(`browsers/${B}/bundle-staging/`)).toEqual([])
  })
})

describe('streaming materialize', () => {
  it('produces a readable tar.gz with every file, via multipart once the output exceeds one part', async () => {
    const bucket = await bucketWithHead()
    const files: Record<string, string> = {}
    for (let i = 0; i < 40; i++)
      files[`Default/dir/file-${i}.bin`] = randomBytes(700).toString('hex') // 不可压缩，输出明显大于一片
    for (const body of Object.values(files))
      await bucket.put(syncObjectKey(B, sha(body)), body)

    const result = await materializeBundleFromVersion(bucket, B, version(files), undefined, { partBytes: 4096 })
    expect(result.ok).toBe(true)
    const stats = bucket.multipartStats()
    expect(stats).toMatchObject({ created: 1, completed: 1, aborted: 0 })
    expect(stats.parts).toBeGreaterThan(3)

    const stored = (await bucket.get(bundleKey(B)))!
    expect(stored.customMetadata?.syncVersion).toBe(VID)
    expect(result.bundleSize).toBe(stored.size)
    const entries = await untar(new Uint8Array(await stored.arrayBuffer()))
    expect(entries.size).toBe(40)
    for (const [path, body] of Object.entries(files))
      expect(entries.get(path)!.toString()).toBe(body)
    expect(bucket.allKeys(`browsers/${B}/bundle-staging/`)).toEqual([])
  })

  it('a small bundle is written with a single put (no multipart)', async () => {
    const bucket = await bucketWithHead()
    await bucket.put(syncObjectKey(B, sha('a')), 'a')
    expect((await materializeBundleFromVersion(bucket, B, version({ A: 'a' }))).ok).toBe(true)
    expect(bucket.multipartStats().created).toBe(0)
  })

  it('a missing object in the middle aborts the multipart upload and keeps the old bundle', async () => {
    const bucket = await bucketWithHead()
    await bucket.put(bundleKey(B), 'previous-bundle')
    const files: Record<string, string> = {}
    for (let i = 0; i < 20; i++)
      files[`f-${String(i).padStart(2, '0')}`] = randomBytes(20_000).toString('hex') // 压缩后仍远大于一片，保证失败前已传出分片
    const bodies = Object.values(files)
    for (const body of bodies.slice(0, 19))
      await bucket.put(syncObjectKey(B, sha(body)), body)

    const result = await materializeBundleFromVersion(bucket, B, version(files), undefined, { partBytes: 4096 })
    expect(result).toMatchObject({ ok: false, reason: 'object_missing' })
    expect(bucket.multipartStats()).toMatchObject({ created: 1, completed: 0, aborted: 1 })
    expect(await (await bucket.get(bundleKey(B)))!.text()).toBe('previous-bundle')
  })

  it('peak extra memory stays far below the profile size (was ~3x before streaming)', async (ctx) => {
    const MIB = 1024 * 1024
    const FILES = 60
    const bucket = await bucketWithHead()
    const entriesByPath: BrowserSyncVersion['files'] = {}
    for (let i = 0; i < FILES; i++) {
      // 每个对象内容不同（否则 hash 相同只存一份），且高度可压缩，产物很小，不干扰测量
      const body = new Uint8Array(MIB).fill(i + 1)
      const hash = createHash('sha256').update(body).digest('hex')
      await bucket.put(syncObjectKey(B, hash), body)
      entriesByPath[`Default/blob-${i}`] = { hash, size: MIB }
    }
    const v = { ...version({}), files: entriesByPath }

    // 采样 arrayBuffers：每读一个对象记一次
    // 运行时打开 gc，采样前强制回收，否则读数里混着尚未回收的垃圾、每次都不一样
    const v8 = await import('node:v8')
    const vm = await import('node:vm')
    v8.setFlagsFromString('--expose-gc')
    const gc = vm.runInNewContext('gc') as () => void
    // 运行时自己就滞留输入时（Node < 24），这个读数量的是运行时而不是实现，断言没有意义：
    // 跳过并说明原因，别为了过测试去放宽阈值（CI 用 Node 24，门禁仍然生效）
    const runtimeRetention = await compressionRetention(gc)
    if (runtimeRetention > 2 * 1024 * 1024) {
      console.info(`[materialize-memory] skipped: 运行时 CompressionStream 滞留输入 ${(runtimeRetention / 1024 / 1024).toFixed(1)} MiB / 8 MiB（node ${process.versions.node}）`)
      ctx.skip()
      return
    }
    gc()
    const baseline = process.memoryUsage().arrayBuffers
    let peak = 0
    const realGet = bucket.get.bind(bucket)
    bucket.get = (async (key: string) => {
      gc()
      peak = Math.max(peak, process.memoryUsage().arrayBuffers - baseline)
      return realGet(key)
    }) as typeof bucket.get

    const result = await materializeBundleFromVersion(bucket, B, v)
    expect(result.ok).toBe(true)
    const multiple = peak / (FILES * MIB)
    console.info(`[materialize-memory] materialize peak extra ArrayBuffer: ${(peak / MIB).toFixed(1)} MiB for a ${FILES} MiB profile (x${multiple.toFixed(2)})`)
    // 流式实现只持有一个分片缓冲（8 MiB）加在途的块
    expect(multiple).toBeLessThan(0.5)
  }, 60_000)
})

describe('buildBrowserSyncStatus bundle freshness', () => {
  async function withHead(type: 'full' | 'delta') {
    const bucket = createMockObjectStore()
    await writeSyncHead(bucket, {
      browserId: B,
      version: VID,
      type,
      lastFullVersion: VID,
      lastFullAt: null,
      deltaBytesSinceLastFull: 0,
      deltaCountSinceLastFull: 0,
      updatedAt: new Date(Date.now() + 60_000).toISOString(),
    })
    return bucket
  }

  it('bundle tagged with head version is fresh', async () => {
    const bucket = await withHead('delta')
    await bucket.put(bundleKey(B), 'x', { customMetadata: { syncVersion: VID } })
    expect(await buildBrowserSyncStatus(bucket, B)).toMatchObject({ bundleVersion: VID, bundleStale: false })
  })

  it('bundle tagged with an older version is stale', async () => {
    const bucket = await withHead('delta')
    await bucket.put(bundleKey(B), 'x', { customMetadata: { syncVersion: 'older' } })
    expect(await buildBrowserSyncStatus(bucket, B)).toMatchObject({ bundleVersion: 'older', bundleStale: true })
  })

  it('untagged bundle behind a delta head is stale; behind a full head it is assumed fresh', async () => {
    const delta = await withHead('delta')
    await delta.put(bundleKey(B), 'x')
    expect(await buildBrowserSyncStatus(delta, B)).toMatchObject({ bundleVersion: null, bundleStale: true })
    const full = await withHead('full')
    await full.put(bundleKey(B), 'x')
    expect(await buildBrowserSyncStatus(full, B)).toMatchObject({ bundleVersion: null, bundleStale: false })
  })
})
