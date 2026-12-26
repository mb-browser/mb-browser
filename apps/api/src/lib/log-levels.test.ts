import { afterEach, describe, expect, it, vi } from 'vitest'
import { envLogPersistLevels, getLogPersistLevels, resetLogPersistLevelsCache } from './log-levels.js'

function dbWithSetting(value: string | null) {
  const first = vi.fn(async () => (value == null ? null : { value }))
  const bind = vi.fn(() => ({ first, run: vi.fn(async () => ({ meta: { changes: 0 } })) }))
  const prepare = vi.fn(() => ({ bind }))
  return { db: { prepare } as unknown as D1Database, prepare }
}

function dbThrowing() {
  const prepare = vi.fn(() => {
    throw new Error('d1 unavailable')
  })
  return { db: { prepare } as unknown as D1Database, prepare }
}

afterEach(() => {
  resetLogPersistLevelsCache()
  delete process.env.LOG_PERSIST_LEVELS
})

describe('envLogPersistLevels', () => {
  it('reads and dedupes LOG_PERSIST_LEVELS', () => {
    process.env.LOG_PERSIST_LEVELS = 'info, WARN ,error'
    expect(envLogPersistLevels()).toEqual(['info', 'warn', 'error'])
  })

  it('treats garbage as unset', () => {
    process.env.LOG_PERSIST_LEVELS = 'nope'
    expect(envLogPersistLevels()).toBeNull()
  })
})

describe('getLogPersistLevels', () => {
  it('prefers env over D1 and does not query', async () => {
    process.env.LOG_PERSIST_LEVELS = 'debug,info'
    const { db, prepare } = dbWithSetting('warn,error')
    await expect(getLogPersistLevels(db)).resolves.toEqual(['debug', 'info'])
    expect(prepare).not.toHaveBeenCalled()
  })

  it('reads the app_settings value and caches it', async () => {
    const { db, prepare } = dbWithSetting('info,warn,error')
    await expect(getLogPersistLevels(db)).resolves.toEqual(['info', 'warn', 'error'])
    await expect(getLogPersistLevels(db)).resolves.toEqual(['info', 'warn', 'error'])
    expect(prepare).toHaveBeenCalledTimes(1)
  })

  it('falls back to defaults when the value is missing or invalid', async () => {
    const missing = dbWithSetting(null)
    await expect(getLogPersistLevels(missing.db)).resolves.toEqual(['warn', 'error'])
    resetLogPersistLevelsCache()
    const invalid = dbWithSetting('nonsense')
    await expect(getLogPersistLevels(invalid.db)).resolves.toEqual(['warn', 'error'])
  })

  it('falls back on D1 errors and caches the failure briefly', async () => {
    const { db, prepare } = dbThrowing()
    await expect(getLogPersistLevels(db)).resolves.toEqual(['warn', 'error'])
    await expect(getLogPersistLevels(db)).resolves.toEqual(['warn', 'error'])
    expect(prepare).toHaveBeenCalledTimes(1)
  })
})
