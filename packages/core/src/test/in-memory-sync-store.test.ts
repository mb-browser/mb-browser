import type { BrowserSyncVersion } from '@mb-browser/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InMemorySyncStore } from './in-memory-sync-store.js'
import { createMockSyncApiClient } from './mock-sync-api.js'

/** 假同步服务端与 apps/api 的锁 / push 语义一致，否则丢锁、交错这些路径在 core 单测里走不到。 */
afterEach(() => {
  vi.restoreAllMocks()
})

const HASH = 'a'.repeat(64)
let seq = 0
function version(parent: string | null, type: 'full' | 'delta' = 'full', files: BrowserSyncVersion['files'] = {}): BrowserSyncVersion {
  const id = `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`
  return {
    version: id,
    parentVersion: parent,
    type,
    browserId: 'b1',
    lastFullVersion: id,
    lastFullAt: null,
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 0,
    uploadedBytes: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    files,
    deleted: [],
    manifestSource: 'client',
  }
}

function setup() {
  const store = new InMemorySyncStore()
  const api = createMockSyncApiClient(store)
  return { store, api }
}

describe('InMemorySyncStore locks', () => {
  it('another holder with an unexpired lock → 409 lock_held; after expiry the lock can be taken', async () => {
    const { store, api } = setup()
    await api.acquireLock({ browserId: 'b1', instanceId: 'a', ttlSeconds: 600 })
    await expect(api.acquireLock({ browserId: 'b1', instanceId: 'b', ttlSeconds: 600 }))
      .rejects.toMatchObject({ status: 409, code: 'lock_held' })
    // 同一实例重入
    await expect(api.acquireLock({ browserId: 'b1', instanceId: 'a', ttlSeconds: 600 })).resolves.toMatchObject({ ok: true })

    store.advanceClock(601_000)
    await expect(api.acquireLock({ browserId: 'b1', instanceId: 'b', ttlSeconds: 600 })).resolves.toMatchObject({ ok: true })
    expect(store.getLock('b1')?.holderInstanceId).toBe('b')
  })

  it('renew: own row succeeds even when expired; missing row or another holder → lock_lost', async () => {
    const { store, api } = setup()
    await api.acquireLock({ browserId: 'b1', instanceId: 'a', ttlSeconds: 600 })
    store.advanceClock(601_000)
    await expect(api.renewLock('b1', 'a', 600)).resolves.toMatchObject({ ok: true })
    await expect(api.renewLock('b1', 'b', 600)).rejects.toMatchObject({ status: 409, code: 'lock_lost' })
    store.dropLock('b1')
    await expect(api.renewLock('b1', 'a', 600)).rejects.toMatchObject({ status: 409, code: 'lock_lost' })
  })

  it('writes need the lock: held by someone else → lock_not_held; nobody holds it → implicitly acquired; no instance id → rejected', async () => {
    const { store, api } = setup()
    const data = new Uint8Array([1])
    await api.acquireLock({ browserId: 'b1', instanceId: 'a', ttlSeconds: 600 })
    await expect(api.uploadSyncObject('b1', HASH, data, 'b')).rejects.toMatchObject({ status: 409, code: 'lock_not_held' })
    await expect(api.uploadBundleStaging('b1', 'v', data, 'b')).rejects.toMatchObject({ code: 'lock_not_held' })
    await expect(api.pushSyncVersion('b1', version(null), 'b')).rejects.toMatchObject({ code: 'lock_not_held' })
    expect(store.getObject('b1', HASH)).toBeNull()

    store.advanceClock(601_000)
    await expect(api.uploadSyncObject('b1', HASH, data, 'b')).resolves.toMatchObject({ ok: true })
    expect(store.getLock('b1')?.holderInstanceId).toBe('b')

    store.dropLock('b1')
    await expect(api.uploadSyncObject('b1', HASH, data)).rejects.toMatchObject({ code: 'lock_not_held' })
  })
})

describe('InMemorySyncStore push', () => {
  it('parent must equal head unless forced; force only accepts full; a version id cannot be reused', async () => {
    const { store, api } = setup()
    const v1 = version(null)
    await api.pushSyncVersion('b1', v1, 'a')
    await expect(api.pushSyncVersion('b1', version(null), 'a')).rejects.toMatchObject({ status: 409, code: 'sync_conflict' })
    await expect(api.pushSyncVersion('b1', version(null, 'delta'), 'a', { force: true })).rejects.toMatchObject({ status: 400 })
    await expect(api.pushSyncVersion('b1', v1, 'a', { force: true })).rejects.toMatchObject({ status: 400, code: 'invalid_body' })
    const forced = version(null)
    await api.pushSyncVersion('b1', forced, 'a', { force: true })
    expect(store.getHead('b1')?.version).toBe(forced.version)
  })

  it('a delta referencing an object that was never uploaded → sync_object_missing', async () => {
    const { store, api } = setup()
    const v1 = version(null)
    await api.pushSyncVersion('b1', v1, 'a')
    const delta = version(v1.version, 'delta', { 'Default/x': { hash: HASH, size: 1 } })
    await expect(api.pushSyncVersion('b1', delta, 'a')).rejects.toMatchObject({ status: 400, code: 'sync_object_missing' })
    store.putObject('b1', HASH, new Uint8Array([1]))
    const retry = version(v1.version, 'delta', { 'Default/x': { hash: HASH, size: 1 } })
    await expect(api.pushSyncVersion('b1', retry, 'a')).resolves.toMatchObject({ ok: true })
  })

  it('head CAS: a head that moved between validation and commit rejects the push, forced or not', async () => {
    const { store, api } = setup()
    const v1 = version(null)
    await api.pushSyncVersion('b1', v1, 'a')
    const other = version(v1.version)
    // 校验通过之后、写 head 之前，head 被别处推进（如 Admin 恢复）
    store.injectFault('pushCommit', () => {
      store.pushVersion(other)
    })
    await expect(api.pushSyncVersion('b1', version(v1.version), 'a', { force: true }))
      .rejects.toMatchObject({ status: 409, code: 'sync_conflict' })
    expect(store.getHead('b1')?.version).toBe(other.version)
  })
})

describe('InMemorySyncStore fault injection', () => {
  it('fails only the Nth matching request and can delay a request until released', async () => {
    const { store, api } = setup()
    store.putObject('b1', HASH, new Uint8Array([1]))
    store.failNth('downloadObject', 2)
    await expect(api.downloadSyncObject('b1', HASH)).resolves.not.toBeNull()
    await expect(api.downloadSyncObject('b1', HASH)).rejects.toThrow(/injected/)
    await expect(api.downloadSyncObject('b1', HASH)).resolves.not.toBeNull()

    let open!: () => void
    store.delayNth('getHead', 1, new Promise<void>((resolve) => {
      open = resolve
    }))
    let done = false
    const pending = api.getSyncHead('b1').then(() => {
      done = true
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(done).toBe(false)
    open()
    await pending
    expect(done).toBe(true)
  })
})
