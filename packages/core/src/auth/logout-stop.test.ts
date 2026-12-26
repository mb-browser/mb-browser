import { describe, expect, it } from 'vitest'
import { stopInstancesForLogout, type LogoutStopController } from './logout-stop.js'

/** 「停止并同步后登出」中同步失败必须让调用方知道，而不是放弃实例照常登出。 */
interface FakeInstance {
  instanceId: string
  browserId: string
  status: 'running' | 'error' | 'stopped'
  lockLost?: boolean
  error?: string
}

function fakeController(initial: FakeInstance[], behavior: Record<string, 'ok' | 'upload_fails' | 'stuck' | 'abandoned_by_user'> = {}) {
  const instances = new Map(initial.map(i => [i.instanceId, { ...i }]))
  const calls: Array<{ instanceId: string, skipSync: boolean }> = []
  const controller: LogoutStopController = {
    getRunningInstances: () => [...instances.values()].filter(i => i.status !== 'stopped').map(i => ({ ...i })),
    async stopInstance(instanceId, options) {
      calls.push({ instanceId, skipSync: options?.skipSync === true })
      const instance = instances.get(instanceId)
      if (!instance)
        return
      if (options?.skipSync || instance.lockLost) {
        instances.delete(instanceId)
        return
      }
      const mode = behavior[instanceId] ?? 'ok'
      if (mode === 'upload_fails') {
        instance.status = 'error'
        instance.error = 'upload failed'
        throw new Error('upload failed')
      }
      if (mode === 'abandoned_by_user') {
        // 等待上传期间用户在列表里点了「跳过同步」：core 放弃实例，等待中的 Stop 以 stop_abandoned 拒绝
        instances.delete(instanceId)
        throw Object.assign(new Error('stop abandoned'), { code: 'stop_abandoned' })
      }
      if (mode === 'stuck')
        return
      instances.delete(instanceId)
    },
    async stopAllInstances(options) {
      for (const id of [...instances.keys()])
        await controller.stopInstance(id, { skipSync: options?.skipSync })
    },
  }
  return { controller, calls, instances }
}

describe('stopInstancesForLogout', () => {
  it('all instances stop and sync → nothing failed', async () => {
    const { controller, calls } = fakeController([
      { instanceId: 'i1', browserId: 'b1', status: 'running' },
      { instanceId: 'i2', browserId: 'b2', status: 'running' },
    ])
    const outcome = await stopInstancesForLogout(controller)
    expect(outcome.failed).toEqual([])
    expect(calls).toEqual([{ instanceId: 'i1', skipSync: false }, { instanceId: 'i2', skipSync: false }])
  })

  it('upload failure → reported, instance kept for retry, never retried without sync', async () => {
    const { controller, calls, instances } = fakeController([
      { instanceId: 'i1', browserId: 'b1', status: 'running' },
      { instanceId: 'i2', browserId: 'b2', status: 'running' },
    ], { i1: 'upload_fails' })
    const outcome = await stopInstancesForLogout(controller)
    expect(outcome.failed).toEqual([{ instanceId: 'i1', browserId: 'b1', reason: 'sync_failed', message: 'upload failed' }])
    expect(instances.has('i1')).toBe(true)
    // 其余实例照常停止并同步
    expect(instances.has('i2')).toBe(false)
    expect(calls.some(call => call.skipSync)).toBe(false)
  })

  it('an instance that lost its lock cannot upload → reported without being stopped', async () => {
    const { controller, calls, instances } = fakeController([
      { instanceId: 'i1', browserId: 'b1', status: 'running', lockLost: true },
    ])
    const outcome = await stopInstancesForLogout(controller)
    expect(outcome.failed).toEqual([{ instanceId: 'i1', browserId: 'b1', reason: 'lock_lost' }])
    expect(calls).toEqual([])
    expect(instances.has('i1')).toBe(true)
  })

  it('stop returned but the instance is still there → reported as still running', async () => {
    const { controller } = fakeController([{ instanceId: 'i1', browserId: 'b1', status: 'running' }], { i1: 'stuck' })
    const outcome = await stopInstancesForLogout(controller)
    expect(outcome.failed).toEqual([{ instanceId: 'i1', browserId: 'b1', reason: 'still_running' }])
  })

  it('user skipped sync for an instance while logout was waiting → not a failure', async () => {
    const { controller } = fakeController([{ instanceId: 'i1', browserId: 'b1', status: 'running' }], { i1: 'abandoned_by_user' })
    expect((await stopInstancesForLogout(controller)).failed).toEqual([])
  })

  it('skipSync: abandons everything, including instances whose upload failed earlier', async () => {
    const { controller, calls, instances } = fakeController([
      { instanceId: 'i1', browserId: 'b1', status: 'error', error: 'upload failed' },
      { instanceId: 'i2', browserId: 'b2', status: 'running', lockLost: true },
    ])
    const outcome = await stopInstancesForLogout(controller, { skipSync: true })
    expect(outcome.failed).toEqual([])
    expect(instances.size).toBe(0)
    expect(calls.every(call => call.skipSync)).toBe(true)
  })
})
