import { afterEach, describe, expect, it, vi } from 'vitest'
import { reportSyncFailure } from './sync-failure-report.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('reportSyncFailure', () => {
  it('reports the failed phase and instance id', async () => {
    const report = vi.fn(async () => ({
      ok: true,
      consecutiveFailures: 1,
      alerted: false,
    }))

    reportSyncFailure({ reportSyncFailure: report } as never, {
      browserId: 'b1',
      instanceId: 'i1',
      phase: 'uploading_bundle',
      message: 'network down',
    })

    expect(report).toHaveBeenCalledWith(
      'b1',
      { phase: 'uploading_bundle', message: 'network down' },
      'i1',
    )
  })

  it('falls back to unknown when the phase is missing', async () => {
    const report = vi.fn(async () => ({
      ok: true,
      consecutiveFailures: 0,
      alerted: false,
    }))

    reportSyncFailure({ reportSyncFailure: report } as never, {
      browserId: 'b1',
      instanceId: 'i1',
      message: 'boom',
    })

    expect(report).toHaveBeenCalledWith('b1', { phase: 'unknown', message: 'boom' }, 'i1')
  })

  it('swallows report failures so the original stop error still surfaces', async () => {
    const report = vi.fn(async () => {
      throw new Error('offline')
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    expect(() => reportSyncFailure({ reportSyncFailure: report } as never, {
      browserId: 'b1',
      instanceId: 'i1',
      phase: 'releasing_lock',
      message: 'sync failed',
    })).not.toThrow()

    await vi.waitFor(() => expect(warn).toHaveBeenCalled())
    expect(report).toHaveBeenCalledOnce()
  })
})
