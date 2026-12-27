import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createMockObjectStore } from '../test/mock-object-store.js'
import { pagedDb } from '../test/paged-d1.js'
import {
  backupObjectPrefix,
  D1_BACKUP_EXCLUDED,
  D1_BACKUP_PAGE_SIZE,
  D1_BACKUP_RESTORE_ORDER,
  D1_BACKUP_TABLES,
  runD1Backup,
} from './d1-backup.js'

const MIGRATIONS_DIR = join(import.meta.dirname, '../../migrations')

/** 按迁移顺序重放 CREATE / DROP / RENAME，得到最终存在的表（排除 *_new 这类中间表）。 */
function finalTablesFromMigrations(): string[] {
  const tables = new Set<string>()
  const files = readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql')).sort()
  for (const file of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8').replace(/--.*$/gm, '')
    const re = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)["`]?|DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`]?(\w+)["`]?|ALTER\s+TABLE\s+["`]?(\w+)["`]?\s+RENAME\s+TO\s+["`]?(\w+)["`]?/gi
    for (const m of sql.matchAll(re)) {
      if (m[1])
        tables.add(m[1])
      else if (m[2])
        tables.delete(m[2])
      else if (m[3] && m[4]) {
        tables.delete(m[3])
        tables.add(m[4])
      }
    }
  }
  return [...tables].sort()
}

describe('D1 backup table guard', () => {
  it('every migrated table is either backed up or explicitly excluded with a reason', () => {
    const backedUp = new Set<string>(D1_BACKUP_TABLES)
    const excluded = new Set(Object.keys(D1_BACKUP_EXCLUDED))
    const unclassified = finalTablesFromMigrations().filter(t => !backedUp.has(t) && !excluded.has(t))
    expect(unclassified).toEqual([])
    for (const t of backedUp)
      expect(excluded.has(t), `${t} both backed up and excluded`).toBe(false)
    for (const reason of Object.values(D1_BACKUP_EXCLUDED))
      expect(reason.length).toBeGreaterThan(0)
  })

  it('backs up user_identities after users and excludes the ephemeral oauth_flows (ADR-023)', () => {
    const order: string[] = [...D1_BACKUP_RESTORE_ORDER]
    expect(D1_BACKUP_TABLES).toContain('user_identities')
    expect(order.indexOf('users')).toBeLessThan(order.indexOf('user_identities'))
    expect(D1_BACKUP_EXCLUDED.oauth_flows).toBeTruthy()
  })

  it('backs up the package license tables in FK order', () => {
    const order: string[] = [...D1_BACKUP_RESTORE_ORDER]
    for (const t of ['package_licenses', 'package_license_activations', 'package_license_launches'])
      expect(order).toContain(t)
    expect(order.indexOf('browsers')).toBeLessThan(order.indexOf('package_licenses'))
    expect(order.indexOf('users')).toBeLessThan(order.indexOf('package_licenses'))
    expect(order.indexOf('package_licenses')).toBeLessThan(order.indexOf('package_license_activations'))
    expect(order.indexOf('package_license_activations')).toBeLessThan(order.indexOf('package_license_launches'))
  })
})

describe('proxy profile grants are backed up', () => {
  it('is in the table list and restored after the tables it references', () => {
    expect(D1_BACKUP_TABLES).toContain('proxy_profile_grants')
    const order: string[] = [...D1_BACKUP_RESTORE_ORDER]
    expect(order).toContain('proxy_profile_grants')
    expect(order.indexOf('users')).toBeLessThan(order.indexOf('proxy_profile_grants'))
    expect(order.indexOf('proxy_profiles')).toBeLessThan(order.indexOf('proxy_profile_grants'))
  })

  it('the restore order lists exactly the backed-up tables', () => {
    expect([...D1_BACKUP_RESTORE_ORDER].sort()).toEqual([...D1_BACKUP_TABLES].sort())
  })
})

describe('runD1Backup paging', () => {
  it('splits large tables into shards listed in the manifest without losing rows', async () => {
    const bucket = createMockObjectStore()
    const total = D1_BACKUP_PAGE_SIZE * 2 + 7
    const rows = Array.from({ length: total }, (_, i) => ({ id: `log-${i}` }))
    const now = new Date('2026-09-16T05:00:00.000Z')
    const result = await runD1Backup({ DB: pagedDb({ sync_log: rows, users: [{ id: 'u1' }] }), STORAGE: bucket }, now)
    expect(result.ok).toBe(true)
    expect(result.rowCounts.sync_log).toBe(total)

    const prefix = backupObjectPrefix(now)
    const manifest = await (await bucket.get(`${prefix}manifest.json`))!.json() as { shards: Record<string, string[]>, format: number }
    expect(manifest.format).toBe(2)
    expect(manifest.shards.sync_log).toHaveLength(3)
    expect(manifest.shards.users).toEqual(['users.json'])

    const restored: Array<Record<string, unknown>> = []
    for (const shard of manifest.shards.sync_log!)
      restored.push(...await (await bucket.get(`${prefix}${shard}`))!.json() as Array<Record<string, unknown>>)
    expect(restored).toEqual(rows)
    expect(restored.some(r => '__mb_rowid' in r)).toBe(false)
  })
})
