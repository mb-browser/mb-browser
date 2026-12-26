import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiHttpError } from '../api/client.js'
import { InMemorySyncStore } from '../test/in-memory-sync-store.js'
import { createMockSyncApiClient } from '../test/mock-sync-api.js'
import { SyncLockKeeper, SyncLockLostError } from './lock-keeper.js'
import { uploadBrowserSync } from './version-sync.js'

/** 续期器贯穿整个持锁期。 */
const roots: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const r of roots.splice(0))
    await rm(r, { recursive: true, force: true })
})

describe('SyncLockKeeper', () => {
  it('keeps renewing through a 15-minute upload; the lock never expires (fake clock)', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-01T00:00:00Z') })
    const store = new InMemorySyncStore()
    const api = createMockSyncApiClient(store)
    const keeper = new SyncLockKeeper({ api, browserId: 'b1', instanceId: 'i1', ttlSeconds: 600, intervalMs: 30_000 })
    await keeper.acquire()

    // 模拟一次 15 分钟的上传：每分钟检查锁仍未过期
    for (let minute = 1; minute <= 15; minute++) {
      await vi.advanceTimersByTimeAsync(60_000)
      const lock = store.getLock('b1')
      expect(lock, `minute ${minute}`).not.toBeNull()
      expect(Date.parse(lock!.expiresAt)).toBeGreaterThan(Date.now())
    }
    expect(vi.mocked(api.renewLock).mock.calls.length).toBeGreaterThanOrEqual(29)
    expect(keeper.lost).toBe(false)

    await keeper.release()
    expect(store.getLock('b1')).toBeNull()
    const calls = vi.mocked(api.renewLock).mock.calls.length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(vi.mocked(api.renewLock).mock.calls.length).toBe(calls)
  })

  it('lock_lost stops renewing, aborts the signal and fires the callback once', async () => {
    vi.useFakeTimers()
    const store = new InMemorySyncStore()
    const api = createMockSyncApiClient(store)
    const onLockLost = vi.fn()
    const keeper = new SyncLockKeeper({ api, browserId: 'b1', instanceId: 'i1', intervalMs: 30_000, onLockLost })
    await keeper.acquire()
    store.dropLock('b1')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(keeper.lost).toBe(true)
    expect(keeper.signal.reason).toBeInstanceOf(SyncLockLostError)
    expect(onLockLost).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(vi.mocked(api.renewLock)).toHaveBeenCalledTimes(1)
    expect(() => keeper.throwIfLost()).toThrow(SyncLockLostError)
    // 锁已丢失：release 不再调服务端
    await keeper.release()
    expect(vi.mocked(api.releaseLock)).not.toHaveBeenCalled()
  })

  it('lock_revoked（管理员强制释放）是终态：不尝试抢回锁，直接判丢锁', async () => {
    vi.useFakeTimers()
    const store = new InMemorySyncStore()
    const api = createMockSyncApiClient(store)
    const onLockLost = vi.fn()
    const keeper = new SyncLockKeeper({
      api,
      browserId: 'b1',
      instanceId: 'i1',
      intervalMs: 30_000,
      onLockLost,
      // 有基线也不能救回来：吊销不是「过期」，抢锁会撤销管理员的动作
      getLocalVersion: async () => null,
    })
    await keeper.acquire()
    store.dropLock('b1')
    const acquireCalls = vi.mocked(api.acquireLock).mock.calls.length
    vi.mocked(api.renewLock).mockRejectedValue(new ApiHttpError(409, 'Lock was revoked by an administrator', 'lock_revoked'))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(keeper.lost).toBe(true)
    expect(onLockLost).toHaveBeenCalledTimes(1)
    // 只允许 acquire() 自身那一次；吊销后不得再抢锁
    expect(vi.mocked(api.acquireLock).mock.calls.length).toBe(acquireCalls)
    expect(vi.mocked(api.getSyncHead)).not.toHaveBeenCalled()
  })

  it('transient renew errors are retried on the next tick', async () => {    vi.useFakeTimers()
    const store = new InMemorySyncStore()
    const api = createMockSyncApiClient(store)
    const keeper = new SyncLockKeeper({ api, browserId: 'b1', instanceId: 'i1', intervalMs: 30_000 })
    await keeper.acquire()
    vi.mocked(api.renewLock).mockRejectedValueOnce(new Error('ECONNRESET'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(keeper.lost).toBe(false)
    expect(vi.mocked(api.renewLock)).toHaveBeenCalledTimes(2)
    await keeper.release()
  })
})

describe('upload aborts when the lock is lost', () => {
  it('lock_lost during object upload → upload rejects and push is never called', async () => {
    const store = new InMemorySyncStore()
    const api = createMockSyncApiClient(store)
    const dir = join(await mkdtemp(join(tmpdir(), 'mb-p25-')), 'b1')
    roots.push(join(dir, '..'))
    await mkdir(join(dir, 'Default'), { recursive: true })
    for (let i = 0; i < 5; i++)
      await writeFile(join(dir, 'Default', `f${i}`), `content-${i}`)

    const keeper = new SyncLockKeeper({ api, browserId: 'b1', instanceId: 'i1', intervalMs: 60_000 })
    await keeper.acquire()
    vi.mocked(api.renewLock).mockRejectedValue(new ApiHttpError(409, 'Lock not held', 'lock_lost'))
    // 第二个对象上传时恰好续期失败
    let uploads = 0
    const realUpload = vi.mocked(api.uploadSyncObject).getMockImplementation()!
    vi.mocked(api.uploadSyncObject).mockImplementation(async (...args) => {
      if (++uploads === 2)
        await keeper.renewNow()
      return realUpload(...args)
    })

    await expect(uploadBrowserSync({ api, browserId: 'b1', instanceId: 'i1', browserDir: dir, mode: 'full', signal: keeper.signal }))
      .rejects.toBeInstanceOf(SyncLockLostError)
    expect(vi.mocked(api.pushSyncVersion)).not.toHaveBeenCalled()
    expect(uploads).toBe(2)
    await keeper.release()
  })
})
