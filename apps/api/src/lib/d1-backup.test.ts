import { describe, expect, it } from 'vitest'
import {
  backupObjectPrefix,
  isExpiredBackupPrefix,
  D1_BACKUP_RETAIN_MS,
  D1_BACKUP_RESTORE_ORDER,
  D1_BACKUP_TABLES,
  pruneD1Backups,
  runD1Backup,
} from './d1-backup.js'
import { createMockObjectStore } from '../test/mock-object-store.js'
import { pagedDb } from '../test/paged-d1.js'

describe('d1 backup prefix', () => {
  it('builds backups/d1/{iso}/', () => {
    const d = new Date('2026-09-16T03:00:00.000Z')
    expect(backupObjectPrefix(d)).toBe('backups/d1/2026-09-16T03-00-00-000Z/')
  })

  it('expires valid prefixes older than 30 days', () => {
    const now = Date.parse('2026-09-16T00:00:00.000Z')
    expect(isExpiredBackupPrefix('backups/d1/2026-08-01T00-00-00-000Z/', now, D1_BACKUP_RETAIN_MS)).toBe(true)
    expect(isExpiredBackupPrefix('backups/d1/2026-09-10T00-00-00-000Z/', now, D1_BACKUP_RETAIN_MS)).toBe(false)
  })

  it('never treats unknown/manual prefixes as expired', () => {
    const now = Date.parse('2026-09-16T00:00:00.000Z')
    expect(isExpiredBackupPrefix('backups/d1/manual/', now, D1_BACKUP_RETAIN_MS)).toBe(false)
    expect(isExpiredBackupPrefix('backups/d1/2026-13-99T00-00-00-000Z/', now, D1_BACKUP_RETAIN_MS)).toBe(false)
  })
})

describe('d1 backup table coverage', () => {
  it('includes browser extensions, proxy profiles, shares and durable history', () => {
    const tables = new Set<string>(D1_BACKUP_TABLES)
    for (const table of [
      'browser_extensions',
      'proxy_profiles',
      'browser_shares',
      'browser_access_audit',
      'browser_config_audit',
      'browser_metadata_audit',
      'sync_log',
      'admin_messages',
      'takeover_requests',
    ]) {
      expect(tables.has(table)).toBe(true)
    }
  })

  it('defines a complete restore order with referenced tables first', () => {
    expect(new Set(D1_BACKUP_RESTORE_ORDER).size).toBe(D1_BACKUP_RESTORE_ORDER.length)
    expect([...D1_BACKUP_RESTORE_ORDER].sort()).toEqual([...D1_BACKUP_TABLES].sort())

    const order: string[] = [...D1_BACKUP_RESTORE_ORDER]
    const index = (table: string) => order.indexOf(table)
    expect(index('proxy_profiles')).toBeLessThan(index('browsers'))
    expect(index('users')).toBeLessThan(index('browsers'))
    expect(index('users')).toBeLessThan(index('browser_extensions'))
    expect(index('users')).toBeLessThan(index('proxy_profiles'))
    expect(index('users')).toBeLessThan(index('browser_shares'))
    expect(index('browsers')).toBeLessThan(index('browser_extensions'))
    expect(index('browsers')).toBeLessThan(index('browser_shares'))
    expect(index('browsers')).toBeLessThan(index('browser_access_audit'))
    expect(index('browsers')).toBeLessThan(index('sync_log'))
    expect(index('browsers')).toBeLessThan(index('admin_messages'))
    expect(index('browsers')).toBeLessThan(index('takeover_requests'))
  })
})

describe('pruneD1Backups', () => {
  it('deletes objects under expired valid prefixes only', async () => {
    const bucket = createMockObjectStore()
    await bucket.put('backups/d1/2026-08-01T00-00-00-000Z/manifest.json', '{}')
    await bucket.put('backups/d1/2026-08-01T00-00-00-000Z/users.json', '[]')
    await bucket.put('backups/d1/2026-09-10T00-00-00-000Z/manifest.json', '{}')
    await bucket.put('backups/d1/manual-keep/users.json', '[]')
    await bucket.put('backups/d1/2026-13-99T00-00-00-000Z/users.json', '[]')

    const now = Date.parse('2026-09-16T00:00:00.000Z')
    const { deleted } = await pruneD1Backups(bucket, now)
    expect(deleted).toBe(2)
    expect(await bucket.head('backups/d1/2026-08-01T00-00-00-000Z/manifest.json')).toBeNull()
    expect(await bucket.head('backups/d1/2026-09-10T00-00-00-000Z/manifest.json')).not.toBeNull()
    expect(await bucket.head('backups/d1/manual-keep/users.json')).not.toBeNull()
    expect(await bucket.head('backups/d1/2026-13-99T00-00-00-000Z/users.json')).not.toBeNull()
  })

  it('keeps the newest complete backup even when every backup is past retention', async () => {
    // 日备连续失败超过保留期：只剩过期备份和失败的 ok:false 记录
    const bucket = createMockObjectStore()
    await bucket.put('backups/d1/2026-07-01T00-00-00-000Z/manifest.json', '{"ok":true}')
    await bucket.put('backups/d1/2026-07-02T00-00-00-000Z/manifest.json', '{"ok":true}')
    await bucket.put('backups/d1/2026-07-02T00-00-00-000Z/users.json', '[]')
    await bucket.put('backups/d1/2026-07-03T00-00-00-000Z/manifest.json', '{"ok":false,"error":"x"}')
    const now = Date.parse('2026-09-16T00:00:00.000Z')
    await pruneD1Backups(bucket, now)
    expect(await bucket.head('backups/d1/2026-07-01T00-00-00-000Z/manifest.json')).toBeNull()
    expect(await bucket.head('backups/d1/2026-07-02T00-00-00-000Z/users.json')).not.toBeNull()
    expect(await bucket.head('backups/d1/2026-07-03T00-00-00-000Z/manifest.json')).toBeNull()
  })
})

describe('runD1Backup success', () => {
  it('dumps every whitelisted table and records restore order', async () => {
    const bucket = createMockObjectStore()
    const rowsByTable: Record<string, unknown[]> = Object.fromEntries(
      D1_BACKUP_TABLES.map(table => [table, [{ id: `${table}-1` }]]),
    )
    const db = pagedDb(rowsByTable as Record<string, Array<Record<string, unknown>>>)

    const now = new Date('2026-09-16T05:00:00.000Z')
    const result = await runD1Backup({ DB: db, STORAGE: bucket }, now)
    expect(result.ok).toBe(true)
    expect(result.tables).toEqual([...D1_BACKUP_TABLES])

    const prefix = backupObjectPrefix(now)
    for (const table of D1_BACKUP_TABLES) {
      expect(result.rowCounts[table]).toBe(1)
      expect(await bucket.head(`${prefix}${table}.json`)).not.toBeNull()
    }

    const manifest = await (await bucket.get(`${prefix}manifest.json`))!.json() as {
      ok: boolean
      tables: string[]
      restoreOrder: string[]
      rowCounts: Record<string, number>
    }
    expect(manifest.ok).toBe(true)
    expect(manifest.tables).toEqual([...D1_BACKUP_TABLES])
    expect(manifest.restoreOrder).toEqual([...D1_BACKUP_RESTORE_ORDER])
    expect(manifest.rowCounts).toEqual(result.rowCounts)
  })
})

describe('runD1Backup failure cleanup', () => {
  it('writes ok:false manifest and prunes partial table dumps', async () => {
    const bucket = createMockObjectStore()
    let selects = 0
    const db = {
      prepare: (sql: string) => {
        if (sql.startsWith('SELECT rowid AS __mb_rowid')) {
          return {
            bind: () => ({
              all: async () => {
                selects++
                if (selects === 1)
                  return { results: [{ __mb_rowid: 1, id: 'u1' }] }
                throw new Error('boom mid-dump')
              },
            }),
          }
        }
        // setAppSetting
        return {
          bind: () => ({
            run: async () => ({ success: true }),
            first: async () => null,
          }),
        }
      },
    } as unknown as D1Database

    const now = new Date('2026-09-16T04:00:00.000Z')
    const result = await runD1Backup({ DB: db, STORAGE: bucket }, now)

    expect(result.ok).toBe(false)
    expect(result.error).toContain('boom')

    const prefix = backupObjectPrefix(now)
    expect(await bucket.head(`${prefix}users.json`)).toBeNull()
    const manifestObj = await bucket.get(`${prefix}manifest.json`)
    expect(manifestObj).not.toBeNull()
    const manifest = await manifestObj!.json() as { ok: boolean, error?: string }
    expect(manifest.ok).toBe(false)
    expect(manifest.error).toContain('boom')
  })
})
