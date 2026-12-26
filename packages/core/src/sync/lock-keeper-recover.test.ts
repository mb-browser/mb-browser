import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserSyncVersion } from '@mb-browser/shared'
import { InMemorySyncStore } from '../test/in-memory-sync-store.js'
import { createMockSyncApiClient } from '../test/mock-sync-api.js'
import { SyncLockKeeper } from './lock-keeper.js'

/** 锁过期但无人接管时恢复持锁；release 与在途续期交叠不算丢锁。 */
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const V1 = '11111111-1111-4111-8111-111111111111'
const V2 = '22222222-2222-4222-8222-222222222222'

function version(id: string, parent: string | null): BrowserSyncVersion {
  return {
    version: id,
    parentVersion: parent,
    type: 'full',
    browserId: 'b1',
    lastFullVersion: id,
    lastFullAt: '2026-01-01T00:00:00.000Z',
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 0,
    uploadedBytes: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    files: { 'Default/Preferences': { hash: 'a'.repeat(64), size: 1 } },
    deleted: [],
    manifestSource: 'client',
  }
}

function setup(localVersion: string | null = V1) {
  const store = new InMemorySyncStore()
  const api = createMockSyncApiClient(store)
  store.pushVersion(version(V1, null))
  const onLockLost = vi.fn()
  const keeper = new SyncLockKeeper({
    api,
    browserId: 'b1',
    instanceId: 'i1',
    ttlSeconds: 600,
    intervalMs: 30_000,
    onLockLost,
    getLocalVersion: async () => localVersion,
  })
  return { store, api, keeper, onLockLost }
}

describe('SyncLockKeeper recovery', () => {
  it('an expired lock that is still ours is simply renewed', async () => {
    const { store, keeper, onLockLost } = setup()
    await keeper.acquire()
    // 休眠 / 断网超过 TTL：锁行过期，但没有别人拿走
    store.advanceClock(601_000)
    await keeper.renewNow()
    expect(keeper.lost).toBe(false)
    expect(onLockLost).not.toHaveBeenCalled()
    expect(Date.parse(store.getLock('b1')!.expiresAt)).toBeGreaterThan(store.now())
    await keeper.release()
  })

  it('lock row gone, nobody pushed → re-acquires and keeps holding without firing onLockLost', async () => {
    const { store, api, keeper, onLockLost } = setup()
    await keeper.acquire()
    store.advanceClock(601_000)
    // 过期的锁行已被服务端清掉（GET /lock 会删过期行）
    store.dropLock('b1')
    await keeper.renewNow()

    expect(keeper.lost).toBe(false)
    expect(keeper.isHeld).toBe(true)
    expect(onLockLost).not.toHaveBeenCalled()
    expect(store.getLock('b1')?.holderInstanceId).toBe('i1')
    // 恢复后继续正常续期
    await keeper.renewNow()
    expect(vi.mocked(api.renewLock)).toHaveBeenCalledTimes(2)
    expect(keeper.lost).toBe(false)
    await keeper.release()
    expect(store.getLock('b1')).toBeNull()
  })

  it('lock row gone and someone pushed meanwhile → lost, and the re-acquired lock is given back', async () => {
    const { store, keeper, onLockLost } = setup()
    await keeper.acquire()
    store.advanceClock(601_000)
    store.dropLock('b1')
    store.pushVersion(version(V2, V1))
    await keeper.renewNow()

    expect(keeper.lost).toBe(true)
    expect(onLockLost).toHaveBeenCalledTimes(1)
    expect(store.getLock('b1')).toBeNull()
  })

  it('lock now held by another instance → lost', async () => {
    const { store, keeper, onLockLost } = setup()
    await keeper.acquire()
    store.dropLock('b1')
    store.acquireLock('b1', 'other', 600)
    await keeper.renewNow()

    expect(keeper.lost).toBe(true)
    expect(onLockLost).toHaveBeenCalledTimes(1)
    expect(store.getLock('b1')?.holderInstanceId).toBe('other')
  })

  it('a renew still in flight when release() runs does not turn into lockLost', async () => {
    const { store, keeper, onLockLost } = setup()
    await keeper.acquire()
    let open!: () => void
    store.delayNth('renewLock', 1, new Promise<void>((resolve) => {
      open = resolve
    }))
    const renewing = keeper.renewNow()
    await keeper.release()
    expect(store.getLock('b1')).toBeNull()
    // 续期请求在 release 之后才到达服务端：锁行已不存在 → lock_lost
    open()
    await renewing

    expect(keeper.lost).toBe(false)
    expect(onLockLost).not.toHaveBeenCalled()
    // 也不会把刚释放的锁重新抢回来
    expect(store.getLock('b1')).toBeNull()
  })

  it('renew failing with network errors for longer than the TTL → verifies by re-acquire + head check', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-01T00:00:00Z') })
    const { store, api, keeper, onLockLost } = setup()
    await keeper.acquire()
    const acquires = vi.mocked(api.acquireLock).mock.calls.length
    vi.mocked(api.renewLock).mockRejectedValue(new Error('ECONNRESET'))

    // TTL 之内：只是重试，不动锁
    await vi.advanceTimersByTimeAsync(300_000)
    expect(vi.mocked(api.acquireLock).mock.calls.length).toBe(acquires)
    expect(keeper.lost).toBe(false)

    // 超过 TTL 仍未续上；期间另一端接管并推送过
    store.dropLock('b1')
    store.pushVersion(version(V2, V1))
    await vi.advanceTimersByTimeAsync(330_000)
    expect(vi.mocked(api.acquireLock).mock.calls.length).toBeGreaterThan(acquires)
    expect(keeper.lost).toBe(true)
    expect(onLockLost).toHaveBeenCalledTimes(1)
    expect(store.getLock('b1')).toBeNull()
  })

  it('without a baseline reader the keeper cannot verify, so lock_lost stays final', async () => {
    const store = new InMemorySyncStore()
    const api = createMockSyncApiClient(store)
    const keeper = new SyncLockKeeper({ api, browserId: 'b1', instanceId: 'i1' })
    await keeper.acquire()
    const acquires = vi.mocked(api.acquireLock).mock.calls.length
    store.dropLock('b1')
    await keeper.renewNow()
    expect(keeper.lost).toBe(true)
    expect(vi.mocked(api.acquireLock).mock.calls.length).toBe(acquires)
  })
})
