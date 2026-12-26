import { describe, expect, it, vi } from 'vitest'
import {
  buildCrashReport,
  createCrashReporter,
  CRASH_DEDUP_WINDOW_MS,
  CRASH_MAX_PER_WINDOW,
  CRASH_MESSAGE_MAX_CHARS,
  CRASH_WINDOW_MS,
  sanitizeCrashText,
  type CrashEnvironment,
} from './crash-report.js'

const environment: CrashEnvironment = {
  appVersion: '1.2.3',
  electronVersion: '36.0.0',
  platform: 'win32',
  arch: 'x64',
  machineId: 'm-1',
  homeDir: 'C:\\Users\\alice',
}

describe('sanitizeCrashText', () => {
  it('replaces the home directory with a tilde', () => {
    expect(sanitizeCrashText('open C:\\Users\\alice\\profile failed', { homeDir: 'C:\\Users\\alice' }))
      .toBe('open ~\\profile failed')
  })

  it('redacts bearer tokens and token query params', () => {
    expect(sanitizeCrashText('Authorization: Bearer abc.def-123')).toBe('Authorization: Bearer [redacted]')
    expect(sanitizeCrashText('GET /x?access_token=secret&y=1')).toBe('GET /x?access_token=[redacted]&y=1')
  })

  it('truncates to the requested limit', () => {
    expect(sanitizeCrashText('x'.repeat(20), { maxChars: 5 })).toBe('xxxxx')
  })
})

describe('buildCrashReport', () => {
  it('carries environment metadata and sanitizes text', () => {
    const report = buildCrashReport(
      {
        kind: 'uncaught_exception',
        message: 'boot failed at C:\\Users\\alice\\app',
        stack: 'Error: boom\n    at C:\\Users\\alice\\app\\main.js:1:1',
      },
      environment,
      new Date('2026-11-20T10:00:00.000Z'),
    )

    expect(report).toMatchObject({
      kind: 'uncaught_exception',
      message: 'boot failed at ~\\app',
      stack: 'Error: boom\n    at ~\\app\\main.js:1:1',
      appVersion: '1.2.3',
      electronVersion: '36.0.0',
      platform: 'win32',
      arch: 'x64',
      machineId: 'm-1',
      occurredAt: '2026-11-20T10:00:00.000Z',
    })
    expect(report).not.toHaveProperty('homeDir')
  })

  it('falls back to unknown and caps oversized messages', () => {
    const report = buildCrashReport({ kind: 'unhandled_rejection', message: '   ' }, environment)
    expect(report.message).toBe('unknown')

    const long = buildCrashReport({ kind: 'unhandled_rejection', message: 'x'.repeat(5_000) }, environment)
    expect(long.message).toHaveLength(CRASH_MESSAGE_MAX_CHARS)
  })
})

describe('createCrashReporter', () => {
  function setup(options?: { enabled?: boolean }) {
    const reportCrash = vi.fn(async () => ({ ok: true }))
    let nowMs = 1_000
    const onError = vi.fn()
    const report = createCrashReporter({
      api: { reportCrash },
      environment,
      isEnabled: () => options?.enabled ?? true,
      now: () => nowMs,
      onError,
    })
    return {
      report,
      reportCrash,
      onError,
      advance: (ms: number) => {
        nowMs += ms
      },
    }
  }

  it('does nothing when reporting is disabled', () => {
    const { report, reportCrash } = setup({ enabled: false })
    report({ kind: 'uncaught_exception', message: 'boom' })
    expect(reportCrash).not.toHaveBeenCalled()
  })

  it('sends one report for the same fingerprint inside the dedup window', () => {
    const { report, reportCrash, advance } = setup()
    report({ kind: 'uncaught_exception', message: 'boom' })
    advance(CRASH_DEDUP_WINDOW_MS - 1)
    report({ kind: 'uncaught_exception', message: 'boom' })
    expect(reportCrash).toHaveBeenCalledOnce()

    advance(1)
    report({ kind: 'uncaught_exception', message: 'boom' })
    expect(reportCrash).toHaveBeenCalledTimes(2)
  })

  it('reports distinct fingerprints', () => {
    const { report, reportCrash } = setup()
    report({ kind: 'uncaught_exception', message: 'one' })
    report({ kind: 'uncaught_exception', message: 'two' })
    report({ kind: 'unhandled_rejection', message: 'one' })
    expect(reportCrash).toHaveBeenCalledTimes(3)
  })

  it('caps reports per window to avoid crash loops', () => {
    const { report, reportCrash } = setup()
    for (let i = 0; i < CRASH_MAX_PER_WINDOW + 5; i++)
      report({ kind: 'render_process_gone', message: `crash-${i}` })
    expect(reportCrash).toHaveBeenCalledTimes(CRASH_MAX_PER_WINDOW)
  })

  it('resets the cap after a full window', () => {
    const { report, reportCrash, advance } = setup()
    for (let i = 0; i < CRASH_MAX_PER_WINDOW; i++)
      report({ kind: 'render_process_gone', message: `crash-${i}` })
    advance(CRASH_WINDOW_MS)
    report({ kind: 'render_process_gone', message: 'later' })
    expect(reportCrash).toHaveBeenCalledTimes(CRASH_MAX_PER_WINDOW + 1)
  })

  it('swallows transport errors and surfaces them through onError', async () => {
    const reportCrash = vi.fn(async () => {
      throw new Error('offline')
    })
    const onError = vi.fn()
    const report = createCrashReporter({
      api: { reportCrash },
      environment,
      onError,
    })

    expect(() => report({ kind: 'uncaught_exception', message: 'boom' })).not.toThrow()
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce())
  })
})
