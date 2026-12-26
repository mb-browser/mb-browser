import { describe, expect, it } from 'vitest'
import {
  DESKTOP_CRASH_MAX_AGE_MS,
  DESKTOP_CRASH_MAX_FUTURE_MS,
  DESKTOP_CRASH_MESSAGE_MAX_CHARS,
  isDuplicateDesktopCrash,
  normalizeDesktopCrashReport,
  recordDesktopCrash,
} from './desktop-crash.js'

const NOW = Date.parse('2026-11-20T10:00:00.000Z')

const validInput = {
  kind: 'uncaught_exception' as const,
  message: 'boom',
  appVersion: '1.2.3',
  platform: 'win32',
  arch: 'x64',
  occurredAt: '2026-11-20T10:00:00.000Z',
}

function createDb(options?: { duplicate?: boolean }) {
  const binds: unknown[][] = []
  const sqls: string[] = []
  const db = {
    prepare(sql: string) {
      sqls.push(sql)
      return {
        bind: (...args: unknown[]) => ({
          run: async () => {
            binds.push(args)
            return { success: true }
          },
          first: async () => (options?.duplicate ? { id: 'existing' } : null),
        }),
      }
    },
  } as unknown as D1Database
  return { db, binds, sqls }
}

describe('normalizeDesktopCrashReport', () => {
  it('rejects missing bodies, unknown kinds, and empty messages', () => {
    expect(normalizeDesktopCrashReport(null, NOW)).toBeNull()
    expect(normalizeDesktopCrashReport({ ...validInput, kind: 'nope' as never }, NOW)).toBeNull()
    expect(normalizeDesktopCrashReport({ ...validInput, message: '   ' }, NOW)).toBeNull()
  })

  it('keeps valid fields and caps oversized text', () => {
    const report = normalizeDesktopCrashReport({
      ...validInput,
      message: 'x'.repeat(5_000),
      stack: 'y'.repeat(20_000),
      processType: 'renderer',
      reason: 'crashed',
      exitCode: 133,
      crashId: 'abc-123',
      machineId: 'm-1',
    }, NOW)

    expect(report).toMatchObject({
      kind: 'uncaught_exception',
      processType: 'renderer',
      reason: 'crashed',
      exitCode: 133,
      crashId: 'abc-123',
      machineId: 'm-1',
      appVersion: '1.2.3',
      platform: 'win32',
      arch: 'x64',
      occurredAt: '2026-11-20T10:00:00.000Z',
    })
    expect(report?.message).toHaveLength(DESKTOP_CRASH_MESSAGE_MAX_CHARS)
    expect(report?.stack).toHaveLength(8_000)
  })

  it('falls back on invalid timestamps and drops unsafe crash ids', () => {
    const report = normalizeDesktopCrashReport({
      ...validInput,
      occurredAt: 'not-a-date',
      exitCode: 1.5,
      crashId: 'bad%id',
    }, NOW)

    expect(report?.occurredAt).toBe(new Date(NOW).toISOString())
    expect(report?.exitCode).toBeUndefined()
    expect(report?.crashId).toBeUndefined()
  })

  it('clamps timestamps outside the accepted clock skew', () => {
    const fallback = new Date(NOW).toISOString()

    const tooNew = normalizeDesktopCrashReport({
      ...validInput,
      occurredAt: new Date(NOW + DESKTOP_CRASH_MAX_FUTURE_MS + 1).toISOString(),
    }, NOW)
    expect(tooNew?.occurredAt).toBe(fallback)

    const tooOld = normalizeDesktopCrashReport({
      ...validInput,
      occurredAt: new Date(NOW - DESKTOP_CRASH_MAX_AGE_MS - 1).toISOString(),
    }, NOW)
    expect(tooOld?.occurredAt).toBe(fallback)

    const inRange = normalizeDesktopCrashReport({
      ...validInput,
      occurredAt: new Date(NOW - DESKTOP_CRASH_MAX_AGE_MS + 1).toISOString(),
    }, NOW)
    expect(inRange?.occurredAt).toBe(new Date(NOW - DESKTOP_CRASH_MAX_AGE_MS + 1).toISOString())
  })

  it('fills required metadata defaults', () => {
    const report = normalizeDesktopCrashReport({ kind: 'unhandled_rejection', message: 'boom' }, NOW)
    expect(report).toMatchObject({
      appVersion: 'unknown',
      platform: 'unknown',
      arch: 'unknown',
    })
  })
})

describe('isDuplicateDesktopCrash', () => {
  it('skips the lookup for non previous_crash reports', async () => {
    const { db, sqls } = createDb({ duplicate: true })
    const report = normalizeDesktopCrashReport(validInput, NOW)!
    await expect(isDuplicateDesktopCrash(db, report)).resolves.toBe(false)
    expect(sqls).toHaveLength(0)
  })

  it('skips the lookup when previous_crash has no crash id', async () => {
    const { db, sqls } = createDb({ duplicate: true })
    const report = normalizeDesktopCrashReport({ ...validInput, kind: 'previous_crash' }, NOW)!
    await expect(isDuplicateDesktopCrash(db, report)).resolves.toBe(false)
    expect(sqls).toHaveLength(0)
  })

  it('dedups previous_crash by crash id', async () => {
    const { db } = createDb({ duplicate: true })
    const report = normalizeDesktopCrashReport({
      ...validInput,
      kind: 'previous_crash',
      crashId: 'abc-123',
    }, NOW)!
    await expect(isDuplicateDesktopCrash(db, report)).resolves.toBe(true)
  })

  it('reports a new previous_crash when nothing matches', async () => {
    const { db } = createDb({ duplicate: false })
    const report = normalizeDesktopCrashReport({
      ...validInput,
      kind: 'previous_crash',
      crashId: 'abc-123',
    }, NOW)!
    await expect(isDuplicateDesktopCrash(db, report)).resolves.toBe(false)
  })
})

describe('recordDesktopCrash', () => {
  it('writes an error app_log with the crash context', async () => {
    const { db, binds } = createDb()
    const report = normalizeDesktopCrashReport({
      ...validInput,
      stack: 'Error: boom',
      machineId: 'm-1',
    }, NOW)!

    await recordDesktopCrash(db, report, 'u1')

    const [
      id,
      ts,
      level,
      name,
      event,
      msg,
      traceId,
      userId,
      instanceId,
      route,
      status,
      durationMs,
      ctxJson,
      errJson,
      browserId,
    ] = binds[0]!
    expect(id).toEqual(expect.any(String))
    expect(ts).toBe('2026-11-20T10:00:00.000Z')
    expect(level).toBe('error')
    expect(name).toBe('desktop')
    expect(event).toBeNull()
    expect(msg).toBe('crash:uncaught_exception')
    expect(traceId).toBeNull()
    expect(userId).toBe('u1')
    expect(instanceId).toBeNull()
    expect(route).toBeNull()
    expect(status).toBeNull()
    expect(durationMs).toBeNull()
    expect(ctxJson).toEqual(expect.stringContaining('"stack":"Error: boom"'))
    expect(errJson).toBeNull()
    expect(browserId).toBeNull()
  })
})
