import { afterEach, describe, expect, it, vi } from 'vitest'
import { notifyAlert } from './alerts.js'

describe('notifyAlert', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('skips when url missing', async () => {
    const r = await notifyAlert({}, {
      kind: 'db_backup_fail',
      title: 't',
      body: 'b',
      at: 'x',
      ctx: {},
    })
    expect(r.skipped).toBe(true)
    expect(r.sent).toBe(false)
  })

  it('POSTs JSON payload when webhook url set', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)

    const payload = {
      kind: 'heartbeat_stale' as const,
      title: 'Stale heartbeats',
      body: '2 active instances stale',
      at: '2026-09-16T00:00:00.000Z',
      ctx: { staleHeartbeatCount: 2 },
    }
    const r = await notifyAlert({ ALERT_WEBHOOK_URL: 'https://hooks.example/alert' }, payload)

    expect(r).toEqual({ sent: true, skipped: false })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls.length).toBe(1)
    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(call[0]).toBe('https://hooks.example/alert')
    expect(call[1]).toMatchObject({ method: 'POST' })
    expect(JSON.parse(String(call[1].body))).toEqual(payload)
  })

  it('returns sent false on non-2xx without throwing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })))

    const r = await notifyAlert(
      { ALERT_WEBHOOK_URL: 'https://hooks.example/alert' },
      { kind: 'db_backup_fail', title: 't', body: 'b', at: 'x', ctx: {} },
    )
    expect(r).toEqual({ sent: false, skipped: false })
  })

  it('returns sent false when fetch throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('network down')
    }))

    const r = await notifyAlert(
      { ALERT_WEBHOOK_URL: 'https://hooks.example/alert' },
      { kind: 'sync_fail', title: 't', body: 'b', at: 'x', ctx: {} },
    )
    expect(r).toEqual({ sent: false, skipped: false })
  })
})
