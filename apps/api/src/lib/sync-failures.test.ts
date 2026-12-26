import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearSyncFailureAlert,
  countConsecutiveSyncFailures,
  normalizeSyncFailurePhase,
  recordSyncFailure,
} from './sync-failures.js'

function createFakeDb(actions: string[] = []) {
  const settings = new Map<string, string>()
  const logs: unknown[][] = []

  const db = {
    prepare(sql: string) {
      return {
        bind: (...args: unknown[]) => ({
          run: async () => {
            if (sql.includes('INSERT INTO sync_log')) {
              logs.push(args)
              actions.unshift('sync_fail')
            }
            else if (sql.includes('INSERT INTO app_settings')) {
              settings.set(String(args[0]), String(args[1]))
            }
            else if (sql.includes('DELETE FROM app_settings')) {
              settings.delete(String(args[0]))
            }
            return { success: true }
          },
          all: async () => ({ results: actions.map(action => ({ action })) }),
          first: async () => {
            const value = settings.get(String(args[0]))
            return value == null ? null : { value }
          },
        }),
      }
    },
  } as unknown as D1Database

  return { db, settings, logs, actions }
}

const env = { ALERT_WEBHOOK_URL: 'https://alert.example/hook' } as Env

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('normalizeSyncFailurePhase', () => {
  it('keeps known phases and maps anything else to unknown', () => {
    expect(normalizeSyncFailurePhase('uploading_bundle')).toBe('uploading_bundle')
    expect(normalizeSyncFailurePhase('releasing_lock')).toBe('releasing_lock')
    expect(normalizeSyncFailurePhase('not_a_phase')).toBe('unknown')
    expect(normalizeSyncFailurePhase(undefined)).toBe('unknown')
    expect(normalizeSyncFailurePhase(42)).toBe('unknown')
  })
})

describe('countConsecutiveSyncFailures', () => {
  it('stops counting at the most recent successful upload', async () => {
    const { db } = createFakeDb(['sync_fail', 'sync_fail', 'upload', 'sync_fail'])
    await expect(countConsecutiveSyncFailures(db, 'b1')).resolves.toBe(2)
  })

  it('returns zero when the latest event is a successful upload', async () => {
    const { db } = createFakeDb(['upload', 'sync_fail'])
    await expect(countConsecutiveSyncFailures(db, 'b1')).resolves.toBe(0)
  })
})

describe('recordSyncFailure', () => {
  it('writes sync_log without alerting before the threshold', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { db, logs } = createFakeDb()

    const result = await recordSyncFailure(db, env, {
      browserId: 'b1',
      instanceId: 'i1',
      phase: 'uploading_bundle',
      message: 'network down',
    })

    expect(result).toEqual({ ok: true, consecutiveFailures: 1, alerted: false })
    expect(logs[0]).toEqual([
      expect.any(String),
      'i1',
      'sync_fail',
      'uploading_bundle: network down',
      expect.any(String),
      'b1',
    ])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('alerts once when three failures happen in a row', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { db, settings } = createFakeDb()

    await recordSyncFailure(db, env, {
      browserId: 'b1',
      instanceId: 'i1',
      phase: 'packing_bundle',
      message: 'first',
    })
    await recordSyncFailure(db, env, {
      browserId: 'b1',
      instanceId: 'i1',
      phase: 'uploading_bundle',
      message: 'second',
    })
    const third = await recordSyncFailure(db, env, {
      browserId: 'b1',
      instanceId: 'i1',
      phase: 'uploading_bundle',
      message: 'third',
    })

    expect(third).toEqual({ ok: true, consecutiveFailures: 3, alerted: true })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(settings.get('sync_fail_alert:b1')).toBeTruthy()
  })

  it('does not alert again for the same failure streak', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { db, settings } = createFakeDb(['sync_fail', 'sync_fail', 'sync_fail'])
    settings.set('sync_fail_alert:b1', '2026-11-20T00:00:00.000Z')

    const result = await recordSyncFailure(db, env, {
      browserId: 'b1',
      instanceId: 'i1',
      phase: 'uploading_bundle',
      message: 'fourth',
    })

    expect(result).toEqual({ ok: true, consecutiveFailures: 4, alerted: false })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('clearSyncFailureAlert', () => {
  it('removes the dedup marker so a later streak can alert again', async () => {
    const { db, settings } = createFakeDb()
    settings.set('sync_fail_alert:b1', '2026-11-20T00:00:00.000Z')

    await clearSyncFailureAlert(db, 'b1')

    expect(settings.has('sync_fail_alert:b1')).toBe(false)
  })
})
