import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { notifyAlert } from './alerts.js'
import {
  ERROR_RATE_LAST_ALERT_KEY,
  parsePositiveInt,
  runErrorRateAlert,
  shouldAlertErrorRate,
} from './error-rate.js'

vi.mock('./alerts.js', () => ({
  notifyAlert: vi.fn(),
  alertEnv: (env: unknown) => env,
}))

const notifyMock = vi.mocked(notifyAlert)

interface FakeDbOptions {
  total?: number
  top?: Array<{ event: string, n: number }>
  lastAt?: string | null
}

function createDb(options: FakeDbOptions = {}) {
  const state = { inserted: [] as unknown[][], lastAt: options.lastAt ?? null }
  const prepare = vi.fn((sql: string) => {
    if (sql.includes('FROM app_logs')) {
      if (sql.includes('GROUP BY'))
        return { bind: () => ({ all: async () => ({ results: options.top ?? [] }) }) }
      return { bind: () => ({ first: async () => ({ n: options.total ?? 0 }) }) }
    }
    if (sql.includes('SELECT value FROM app_settings')) {
      return {
        bind: () => ({
          first: async () => (state.lastAt == null ? null : { value: state.lastAt }),
        }),
      }
    }
    if (sql.includes('INSERT INTO app_settings')) {
      return {
        bind: (...args: unknown[]) => {
          state.inserted.push(args)
          state.lastAt = String(args[1])
          return { run: async () => ({}) }
        },
      }
    }
    throw new Error(`unexpected sql: ${sql}`)
  })
  return { db: { prepare } as unknown as D1Database, state, prepare }
}

function createEnv(db: D1Database, threshold?: string): Env {
  return { DB: db, ERROR_RATE_ALERT_THRESHOLD: threshold } as unknown as Env
}

beforeEach(() => {
  notifyMock.mockReset()
  notifyMock.mockResolvedValue({ sent: true, skipped: false })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  delete process.env.ERROR_RATE_ALERT_THRESHOLD
})

describe('error rate helpers', () => {
  it('parses positive thresholds with fallback', () => {
    expect(parsePositiveInt('5', 3)).toBe(5)
    expect(parsePositiveInt('0', 3)).toBe(3)
    expect(parsePositiveInt('nope', 3)).toBe(3)
    expect(parsePositiveInt(undefined, 3)).toBe(3)
  })

  it('compares total against threshold', () => {
    expect(shouldAlertErrorRate(2, 3)).toBe(false)
    expect(shouldAlertErrorRate(3, 3)).toBe(true)
    expect(shouldAlertErrorRate(100, 0)).toBe(false)
  })
})

describe('runErrorRateAlert', () => {
  const now = Date.parse('2026-11-22T12:00:00.000Z')

  it('does nothing below threshold', async () => {
    const { db } = createDb({ total: 2 })
    const result = await runErrorRateAlert(createEnv(db), now)
    expect(result).toEqual({ alerted: false, reason: 'below_threshold', total: 2 })
    expect(notifyMock).not.toHaveBeenCalled()
  })

  it('sends once and records the cooldown', async () => {
    const { db, state } = createDb({
      total: 5,
      top: [{ event: 'api.request.fail', n: 4 }],
    })
    const result = await runErrorRateAlert(createEnv(db), now)
    expect(result).toEqual({ alerted: true, reason: 'ok', total: 5 })
    expect(notifyMock).toHaveBeenCalledOnce()
    expect(notifyMock.mock.calls[0]![1]).toMatchObject({ kind: 'error_rate' })
    expect(state.inserted).toHaveLength(1)
    expect(state.inserted[0]![0]).toBe(ERROR_RATE_LAST_ALERT_KEY)
  })

  it('honors the cooldown window', async () => {
    const { db } = createDb({
      total: 9,
      lastAt: new Date(now - 10 * 60_000).toISOString(),
    })
    const result = await runErrorRateAlert(createEnv(db), now)
    expect(result).toEqual({ alerted: false, reason: 'cooldown', total: 9 })
    expect(notifyMock).not.toHaveBeenCalled()
  })

  it('does not set cooldown when the webhook is missing', async () => {
    notifyMock.mockResolvedValue({ sent: false, skipped: true })
    const { db, state } = createDb({ total: 5 })
    const result = await runErrorRateAlert(createEnv(db), now)
    expect(result.reason).toBe('no_webhook')
    expect(state.inserted).toHaveLength(0)
  })

  it('reports delivery failure and retries on the next tick', async () => {
    notifyMock.mockResolvedValue({ sent: false, skipped: false })
    const { db, state } = createDb({ total: 5 })
    const result = await runErrorRateAlert(createEnv(db), now)
    expect(result).toEqual({ alerted: false, reason: 'webhook_failed', total: 5 })
    expect(state.inserted).toHaveLength(0)
  })

  it('supports disabling with threshold=0', async () => {
    const { db } = createDb({ total: 99 })
    const result = await runErrorRateAlert(createEnv(db, '0'), now)
    expect(result).toEqual({ alerted: false, reason: 'disabled' })
    expect(notifyMock).not.toHaveBeenCalled()
  })
})