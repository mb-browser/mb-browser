import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createControllerHarness, type ControllerHarness } from '../test/controller-harness.js'
import { StartCancelledError } from './start-cancelled.js'

vi.mock('./process-exit.js', () => ({
  isBrowserProcessRunning: async () => false,
  waitForProcessExit: async () => {},
  waitForBrowserDirProcessExit: async () => {},
  terminateBrowserProcess: async () => {},
  listBrowserProcessPids: async () => [],
}))

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Stop / 退出必须能取消还在队列里的操作，而不只是已建实例的那次 start。 */
describe('queued lifecycle operations are cancelled by stop', () => {
  let h: ControllerHarness | undefined
  let appQuitting = false

  afterEach(async () => {
    const current = h
    h = undefined
    appQuitting = false
    await current?.cleanup()
    vi.restoreAllMocks()
  }, 60_000)

  async function setup() {
    h = await createControllerHarness({ deps: { isShuttingDown: () => appQuitting } })
    return h
  }

  /** 第一次 start 卡在 launch；返回放行函数。 */
  function holdLaunch(): () => void {
    let open!: () => void
    h!.launches.gate = new Promise<void>((resolve) => {
      open = resolve
    })
    return () => {
      h!.launches.gate = null
      open()
    }
  }

  it('start (running) + start (queued) + stop → launched once, nothing left running', async () => {
    const { controller, launches } = await setup()
    const release = holdLaunch()
    const first = controller.start('q-stop')
    await vi.waitFor(() => expect(launches.count).toBe(1))
    const second = controller.start('q-stop')
    const firstOutcome = first.catch(e => e)
    const secondOutcome = second.catch(e => e)

    const inst = controller.getRunningInstances().find(i => i.browserId === 'q-stop')!
    const stopping = controller.stopInstance(inst.instanceId, { source: 'ipc' })
    release()
    await stopping

    expect(await firstOutcome).toBeInstanceOf(StartCancelledError)
    expect(await secondOutcome).toBeInstanceOf(StartCancelledError)
    await sleep(100)
    expect(launches.count).toBe(1)
    expect(launches.open).toBe(0)
    expect(controller.getRunningInstances()).toEqual([])
    expect(h!.store.getLock('q-stop')).toBeNull()
  }, 30_000)

  it('stopAllInstances returns only after the queue drained; no launch happens afterwards', async () => {
    const { controller, launches } = await setup()
    const release = holdLaunch()
    const outcomes = [controller.start('q-quit').catch(e => e)]
    await vi.waitFor(() => expect(launches.count).toBe(1))
    outcomes.push(controller.start('q-quit').catch(e => e), controller.restart('q-quit').catch(e => e))

    const stopAll = controller.stopAllInstances({ skipSync: true })
    release()
    await stopAll

    // 返回时队列已排空：排队的 start 都已被拒，不需要再等
    expect(launches.count).toBe(1)
    expect(launches.open).toBe(0)
    expect(controller.getRunningInstances()).toEqual([])
    for (const outcome of await Promise.all(outcomes))
      expect(outcome).toBeInstanceOf(StartCancelledError)
    await sleep(100)
    expect(launches.count).toBe(1)
    expect(h!.store.getLock('q-quit')).toBeNull()
  }, 30_000)

  it('a queued force upload is rejected by shutdown and sends nothing', async () => {
    const { controller, launches, api } = await setup()
    const dir = h!.browserDir('q-force')
    await mkdir(join(dir, 'Default'), { recursive: true })
    await writeFile(join(dir, 'Default', 'Preferences'), 'local')

    const release = holdLaunch()
    const starting = controller.start('q-force').catch(e => e)
    await vi.waitFor(() => expect(launches.count).toBe(1))
    const forced = controller.forceUploadBrowser('q-force').catch(e => e)
    const resolved = controller.resolveSyncConflict('q-force', 'local').catch(e => e)
    const forked = controller.forkLocalBrowser('q-force').catch(e => e)

    const stopAll = controller.stopAllInstances({ skipSync: true })
    release()
    await stopAll

    expect(await starting).toBeInstanceOf(StartCancelledError)
    expect(await forced).toBeInstanceOf(StartCancelledError)
    expect(await resolved).toBeInstanceOf(StartCancelledError)
    expect(await forked).toBeInstanceOf(StartCancelledError)
    expect(vi.mocked(api.pushSyncVersion)).not.toHaveBeenCalled()
    expect(vi.mocked(api.cloneUserBrowser)).not.toHaveBeenCalled()
    expect(h!.store.getHead('q-force')).toBeNull()
  }, 30_000)

  it('new operations are refused while the app is quitting, and accepted again after a logout-style stopAll', async () => {
    const { controller, launches } = await setup()
    // 登出式的 stopAll：结束后还能正常启动
    await controller.stopAllInstances()
    const inst = await controller.start('q-after')
    expect(inst.status).toBe('running')
    await controller.stopInstance(inst.instanceId, { skipSync: true })

    appQuitting = true
    const before = launches.count
    await expect(controller.start('q-after')).rejects.toBeInstanceOf(StartCancelledError)
    await expect(controller.forceUploadBrowser('q-after')).rejects.toBeInstanceOf(StartCancelledError)
    expect(launches.count).toBe(before)
  }, 30_000)
})
