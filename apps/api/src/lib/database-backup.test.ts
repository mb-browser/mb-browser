import { describe, expect, it } from 'vitest'
import type { DatabaseBackup } from '../ports/database-backup.js'
import { createMockObjectStore } from '../test/mock-object-store.js'
import { backupPrefixesOf, isExpiredStampedBackupPrefix, stampedBackupPrefix, stampedBackupPrefixToMs } from './backup-prefix.js'
import { DB_BACKUP_LAST_AT_KEY, DB_BACKUP_LAST_OK_KEY, getDatabaseBackupStatus, runDatabaseBackup } from './database-backup.js'

function settingsDb() {
  const rows = new Map<string, string>()
  const db = {
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => ({
        run: async () => {
          rows.set(String(args[0]), String(args[1]))
          return { success: true }
        },
        first: async () => (/select/i.test(sql) && rows.has(String(args[0])) ? { value: rows.get(String(args[0])) } : null),
      }),
    }),
  } as unknown as D1Database
  return { db, rows }
}

function fakeBackup(ok: boolean): DatabaseBackup {
  return {
    run: async () => ({ ok, prefix: 'backups/x/p/', tables: [], rowCounts: {}, ...(ok ? {} : { error: 'boom' }) }),
    prune: async () => ({ deleted: 0 }),
  }
}

describe('stamped backup prefixes', () => {
  it('round-trips timestamps under any root and ignores foreign prefixes', () => {
    const now = new Date('2026-09-16T03:00:00.123Z')
    const prefix = stampedBackupPrefix('backups/sqlite/', now)
    expect(prefix).toBe('backups/sqlite/2026-09-16T03-00-00-123Z/')
    expect(stampedBackupPrefixToMs('backups/sqlite/', prefix)).toBe(now.getTime())
    expect(stampedBackupPrefixToMs('backups/d1/', prefix)).toBeNull()
    expect(isExpiredStampedBackupPrefix('backups/sqlite/', 'backups/sqlite/manual/', Date.now())).toBe(false)
    expect(backupPrefixesOf('r/', ['r/b/x', 'r/a/y', 'r/a/z', 'r/loose', 'q/c/1'])).toEqual(['r/a/', 'r/b/'])
  })
})

describe('runDatabaseBackup', () => {
  it('uses the injected implementation and records success', async () => {
    const { db, rows } = settingsDb()
    const now = new Date('2026-09-16T03:00:00.000Z')
    const result = await runDatabaseBackup({ DB: db, STORAGE: createMockObjectStore(), DB_BACKUP: fakeBackup(true) }, now)
    expect(result.prefix).toBe('backups/x/p/')
    expect(rows.get(DB_BACKUP_LAST_AT_KEY)).toBe(now.toISOString())
    expect(rows.get(DB_BACKUP_LAST_OK_KEY)).toBe('1')
    expect(await getDatabaseBackupStatus(db)).toEqual({ lastAt: now.toISOString(), lastOk: true })
  })

  it('records failure without moving lastAt', async () => {
    const { db, rows } = settingsDb()
    const result = await runDatabaseBackup({ DB: db, STORAGE: createMockObjectStore(), DB_BACKUP: fakeBackup(false) })
    expect(result.ok).toBe(false)
    expect(rows.has(DB_BACKUP_LAST_AT_KEY)).toBe(false)
    expect(rows.get(DB_BACKUP_LAST_OK_KEY)).toBe('0')
  })

  it('falls back to the table JSON export when nothing is injected', async () => {
    const { db } = settingsDb()
    const store = createMockObjectStore()
    const dumpDb = {
      prepare: (sql: string) => sql.startsWith('SELECT rowid')
        ? { bind: () => ({ all: async () => ({ results: [] }) }) }
        : db.prepare(sql),
    } as unknown as D1Database
    const result = await runDatabaseBackup({ DB: dumpDb, STORAGE: store }, new Date('2026-09-16T03:00:00.000Z'))
    expect(result.ok).toBe(true)
    expect(await store.head('backups/d1/2026-09-16T03-00-00-000Z/manifest.json')).not.toBeNull()
  })
})
