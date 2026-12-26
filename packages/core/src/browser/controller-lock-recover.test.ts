import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiHttpError } from '../api/client.js'
import { SyncLockLostError } from '../sync/lock-keeper.js'
import { SyncConflictError } from '../sync/sync-conflict.js'
import { createControllerHarness, type ControllerHarness } from '../test/controller-harness.js'
import { StopAbandonedError } from './stop-abandoned.js'

vi.mock('./process-exit.js', () => ({
  isBrowserProcessRunning: async () => false,
  waitForProcessExit: async () => {},
  waitForBrowserDirProcessExit: async () => {},
  terminateBrowserProcess: async () => {},
  listBrowserProcessPids: async () => [],
}))

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('controller lock recovery and abandon', () => {
  let h: ControllerHarness | undefined

  afterEach(async () => {
    const current = h
    h = undefined
    await current?.cleanup()
    vi.restoreAllMocks()
  }, 60_000)

  /** 启动一个实例并让本机相对 head 干净（先正常停一次再启动）。续期间隔 30ms。 */
  async function running(browserId: string) {
    h = await createControllerHarness({ timings: { heartbeatIntervalMs: 30 } })
    const first = await h.controller.start(browserId)
    await writeFile(join(h.browserDir(browserId), 'Default', 'Preferences'), 'v1')
    await h.controller.stopInstance(first.instanceId)
    const inst = await h.controller.start(browserId)
    return inst
  }

  const state = (instanceId: string) => h!.controller.getRunningInstances().find(i => i.instanceId === instanceId)

  /** 等到下一次续期确实发生过。 */
  async function nextRenewTick() {
    const before = vi.mocked(h!.api.renewLock).mock.calls.length
    await vi.waitFor(() => expect(vi.mocked(h!.api.renewLock).mock.calls.length).toBeGreaterThan(before + 1))
  }

  it('lock expired while asleep, nobody took over → still holding, Stop uploads normally', async () => {
    const inst = await running('rc4-sleep')
    const headBefore = h!.store.getHead('rc4-sleep')!.version
    // 休眠超过 TTL，过期的锁行被服务端清掉
    h!.store.advanceClock(601_000)
    h!.store.dropLock('rc4-sleep')
    await nextRenewTick()

    expect(state(inst.instanceId)?.lockLost).toBeFalsy()
    expect(h!.store.getLock('rc4-sleep')?.holderInstanceId).toBe(inst.instanceId)

    await writeFile(join(h!.browserDir('rc4-sleep'), 'Default', 'Preferences'), 'v2-after-sleep')
    await h!.controller.stopInstance(inst.instanceId)
    const head = h!.store.getHead('rc4-sleep')!
    expect(head.version).not.toBe(headBefore)
    expect(h!.store.getVersion('rc4-sleep', head.version)!.parentVersion).toBe(headBefore)
    expect(h!.store.getLock('rc4-sleep')).toBeNull()
  }, 30_000)

  it('someone pushed while the lock was expired → lockLost, and Stop surfaces the conflict instead of dropping the upload silently', async () => {
    const inst = await running('rc4-pushed')
    h!.store.advanceClock(601_000)
    h!.store.dropLock('rc4-pushed')
    // 另一台设备在本机恢复之前拿到锁（pushFromOtherDevice 第一次调用用的就是这个实例 id），推送后释放
    h!.store.acquireLock('rc4-pushed', 'other-device-1', 600)
    const theirs = await h!.pushFromOtherDevice('rc4-pushed', { 'Default/Preferences': 'theirs' })
    await vi.waitFor(() => expect(state(inst.instanceId)?.lockLost).toBe(true))

    await writeFile(join(h!.browserDir('rc4-pushed'), 'Default', 'Preferences'), 'mine')
    const err = await h!.controller.stopInstance(inst.instanceId).catch(e => e)
    expect(err).toBeInstanceOf(SyncConflictError)
    // 没有覆盖对方的推送，本机数据仍在，等用户三选
    expect(h!.store.getHead('rc4-pushed')?.version).toBe(theirs.version)
    expect(state(inst.instanceId)?.status).toBe('error')
  }, 30_000)

  it('lock briefly held by someone who left without pushing → Stop re-acquires and uploads', async () => {
    const inst = await running('rc4-brief')
    const headBefore = h!.store.getHead('rc4-brief')!.version
    h!.store.dropLock('rc4-brief')
    h!.store.acquireLock('rc4-brief', 'visitor', 600)
    await vi.waitFor(() => expect(state(inst.instanceId)?.lockLost).toBe(true))
    h!.store.releaseLock('rc4-brief', 'visitor')

    await writeFile(join(h!.browserDir('rc4-brief'), 'Default', 'Preferences'), 'mine')
    await h!.controller.stopInstance(inst.instanceId)
    expect(h!.store.getHead('rc4-brief')?.version).not.toBe(headBefore)
    expect(h!.controller.getRunningInstances()).toEqual([])
  }, 30_000)

  it('lock still held by another device at Stop → no upload, instance is closed', async () => {
    const inst = await running('rc4-taken')
    const headBefore = h!.store.getHead('rc4-taken')!.version
    h!.store.dropLock('rc4-taken')
    h!.store.acquireLock('rc4-taken', 'other-device', 600)
    await vi.waitFor(() => expect(state(inst.instanceId)?.lockLost).toBe(true))

    await writeFile(join(h!.browserDir('rc4-taken'), 'Default', 'Preferences'), 'mine')
    await h!.controller.stopInstance(inst.instanceId)
    expect(h!.store.getHead('rc4-taken')?.version).toBe(headBefore)
    expect(h!.store.getLock('rc4-taken')?.holderInstanceId).toBe('other-device')
    expect(h!.controller.getRunningInstances()).toEqual([])
  }, 30_000)

  it('a write rejected with lock_not_held (lock taken mid-upload) is reported as lock_lost', async () => {
    h = await createControllerHarness()
    const inst = await h.controller.start('r0-not-held')
    await writeFile(join(h.browserDir('r0-not-held'), 'Default', 'Preferences'), 'mine')
    // 续期间隔很长：丢锁只能从写入被拒发现
    h.store.injectFault('uploadStaging', () => {
      h!.store.dropLock('r0-not-held')
      h!.store.acquireLock('r0-not-held', 'other-device', 600)
    })
    const err = await h.controller.stopInstance(inst.instanceId).catch(e => e)
    expect(err).toBeInstanceOf(SyncLockLostError)
    expect(state(inst.instanceId)?.lockLost).toBe(true)
    expect(vi.mocked(h.api.pushSyncVersion)).not.toHaveBeenCalled()
  }, 30_000)

  it('032: a write rejected with lock_revoked marks the lock lost, and the next Stop closes without uploading', async () => {
    h = await createControllerHarness()
    const inst = await h.controller.start('r0-revoked')
    await writeFile(join(h.browserDir('r0-revoked'), 'Default', 'Preferences'), 'mine')
    const headBefore = h.store.getHead('r0-revoked')?.version ?? null
    // 管理员强制释放：写入与之后的重新抢锁都被服务端以 lock_revoked 拒绝
    const revoked = () => {
      throw new ApiHttpError(409, 'Lock was revoked by an administrator', 'lock_revoked')
    }
    h.store.injectFault('uploadStaging', revoked)
    h.store.injectFault('acquireLock', revoked, { persistent: true })

    const err = await h.controller.stopInstance(inst.instanceId).catch(e => e)
    expect(err).toBeInstanceOf(SyncLockLostError)
    expect(state(inst.instanceId)?.lockLost).toBe(true)

    // 再次 Stop：重新抢锁被拒 → 不上传直接关闭，不会卡在 error 里反复重试
    await h.controller.stopInstance(inst.instanceId)
    expect(h.controller.getRunningInstances()).toEqual([])
    expect(vi.mocked(h.api.pushSyncVersion)).not.toHaveBeenCalled()
    expect(h.store.getHead('r0-revoked')?.version ?? null).toBe(headBefore)
  }, 30_000)

  it('skip-sync during a stuck upload aborts it; nothing is pushed and the waiting Stop reports "abandoned"', async () => {
    h = await createControllerHarness()
    const inst = await h.controller.start('rc8-stuck')
    const dir = h.browserDir('rc8-stuck')
    for (const name of ['a', 'b', 'c'])
      await writeFile(join(dir, 'Default', name), name)

    // 第 2 个对象的上传卡住
    let open!: () => void
    h.store.delayNth('uploadObject', 2, new Promise<void>((resolve) => {
      open = resolve
    }))
    const objects = vi.mocked(h.api.uploadSyncObject)
    const waiting = h.controller.stopInstance(inst.instanceId, { source: 'ipc' })
    const waitingOutcome = waiting.then(() => 'resolved', e => e)
    // 显式给 5s：vi.waitFor 默认 1s，八个包并行跑满 CPU 时上传两次的调度会超时（假红）
    await vi.waitFor(() => expect(objects.mock.calls.length).toBe(2), { timeout: 5000 })

    await h.controller.stopInstance(inst.instanceId, { skipSync: true, source: 'ipc' })
    expect(h.controller.getRunningInstances()).toEqual([])
    // 最初那次 Stop 不必等卡住的请求返回，并且不是「成功」
    expect(await Promise.race([waitingOutcome, sleep(500).then(() => 'still-pending')])).toBeInstanceOf(StopAbandonedError)

    // 卡住的请求事后返回：上传在下一个检查点中止，不再传后续对象、不 push
    open()
    await sleep(100)
    expect(objects.mock.calls.length).toBe(2)
    expect(vi.mocked(h.api.pushSyncVersion)).not.toHaveBeenCalled()
    expect(h.store.getHead('rc8-stuck')).toBeNull()
    expect(h.controller.getRunningInstances()).toEqual([])
  }, 30_000)
})
