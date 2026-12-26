import { describe, expect, it } from 'vitest'
import { createSqliteD1, seedUserAndBrowser, type SqliteD1 } from '../test/sqlite-d1.js'
import {
  listAdminOperationsAudit,
  listAdminOperationsAuditPage,
  rowToBrowserAccessAudit,
} from './browser-audit.js'

function accessRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'a1',
    browser_id: 'b1',
    browser_name: 'Browser One',
    action: 'create',
    actor_user_id: 'u1',
    actor_username: 'alice',
    from_user_id: null,
    from_username: null,
    to_user_id: 'u1',
    to_username: 'alice',
    details_json: '{"createdAsPool":false}',
    created_at: '2026-11-21T10:00:00.000Z',
    ...overrides,
  }
}

function updateRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'm1',
    browser_id: 'b1',
    browser_name: 'Browser One',
    user_id: 'u1',
    username: 'alice',
    action: 'metadata_update',
    changed_fields_json: '["notes"]',
    before_json: '{"notes":null}',
    after_json: '{"notes":"x"}',
    client: 'desktop',
    instance_id: null,
    created_at: '2026-11-21T11:00:00.000Z',
    ...overrides,
  }
}

describe('rowToBrowserAccessAudit', () => {
  it('parses detail JSON and snapshots', () => {
    expect(rowToBrowserAccessAudit(accessRow())).toMatchObject({
      browserId: 'b1',
      browserName: 'Browser One',
      action: 'create',
      actorUsername: 'alice',
      fromUsername: null,
      toUsername: 'alice',
      details: { createdAsPool: false },
    })
  })

  it('tolerates malformed details JSON', () => {
    expect(rowToBrowserAccessAudit(accessRow({ details_json: '{bad' })).details).toBeNull()
  })
})

function insertRow(d1: SqliteD1, table: string, row: Record<string, unknown>): void {
  const cols = Object.keys(row)
  d1.raw.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(...cols.map(col => row[col] as string | number | null))
}

function syncRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 's1',
    browser_id: 'b1',
    browser_name: 'Browser One',
    instance_id: 'inst-1',
    action: 'lock_acquire',
    detail: null,
    created_at: '2026-11-21T13:00:00.000Z',
    ...overrides,
  }
}

function auditDb(tables: {
  access?: Array<Record<string, unknown>>
  metadata?: Array<Record<string, unknown>>
  config?: Array<Record<string, unknown>>
  sync?: Array<Record<string, unknown>>
} = {}): SqliteD1 {
  const d1 = createSqliteD1()
  seedUserAndBrowser(d1, { userId: 'u1', browserId: 'b1' })
  seedUserAndBrowser(d1, { userId: 'u1', browserId: 'b2' })
  for (const row of tables.access ?? [])
    insertRow(d1, 'browser_access_audit', row)
  for (const row of tables.metadata ?? [])
    insertRow(d1, 'browser_metadata_audit', row)
  for (const row of tables.config ?? [])
    insertRow(d1, 'browser_config_audit', row)
  for (const row of tables.sync ?? [])
    insertRow(d1, 'sync_log', row)
  return d1
}

describe('listAdminOperationsAudit', () => {
  it('merges access / metadata / config in descending time order', async () => {
    const db = auditDb({
      access: [accessRow()],
      metadata: [updateRow()],
      config: [updateRow({
        id: 'c1',
        action: 'browser_config_update',
        changed_fields_json: '["timezone"]',
        created_at: '2026-11-21T12:00:00.000Z',
      })],
    })
    const entries = await listAdminOperationsAudit(db, { limit: 10 })
    expect(entries.map(entry => entry.source)).toEqual(['config', 'metadata', 'access'])
  })

  it('includes sync / lock / takeover logs with instance attribution', async () => {
    const db = auditDb({ sync: [syncRow()] })
    const entries = await listAdminOperationsAudit(db, { source: 'sync' })
    expect(entries).toEqual([expect.objectContaining({
      source: 'sync',
      action: 'lock_acquire',
      actorUsername: 'inst-1',
      browserName: 'Browser One',
      details: { instanceId: 'inst-1', detail: null },
    })])
  })

  it('filters by source and action', async () => {
    const db = auditDb({
      access: [accessRow()],
      metadata: [updateRow()],
      config: [updateRow({ id: 'c1', action: 'browser_config_update' })],
    })
    const metadataOnly = await listAdminOperationsAudit(db, { source: 'metadata' })
    expect(metadataOnly).toHaveLength(1)
    expect(metadataOnly[0]).toMatchObject({
      source: 'metadata',
      action: 'metadata_update',
      actorUsername: 'alice',
    })
    expect(metadataOnly[0]?.details).toMatchObject({
      changedFields: ['notes'],
      before: { notes: null },
      after: { notes: 'x' },
    })

    const createOnly = await listAdminOperationsAudit(db, { action: 'create' })
    expect(createOnly).toHaveLength(1)
    expect(createOnly[0]?.source).toBe('access')
  })

  it('filters by browser id and caps the result', async () => {
    const db = auditDb({
      access: [
        accessRow(),
        accessRow({ id: 'a2', browser_id: 'b2', browser_name: 'Browser Two' }),
      ],
    })
    const entries = await listAdminOperationsAudit(db, { browserId: 'b2', limit: 1 })
    expect(entries).toHaveLength(1)
    expect(entries[0]?.browserName).toBe('Browser Two')
  })
})

describe('filters are applied in SQL, not after a per-table LIMIT', () => {
  /** b2 有 300 条较新的同步日志，b1 只有一条更早的。 */
  function busyDb(): SqliteD1 {
    const rows = [syncRow({ id: 'old-b1', action: 'sync_fail', created_at: '2026-11-01T00:00:00.000Z' })]
    for (let i = 0; i < 300; i++) {
      rows.push(syncRow({
        id: `n-${String(i).padStart(3, '0')}`,
        browser_id: 'b2',
        browser_name: 'Browser Two',
        action: 'upload',
        created_at: new Date(Date.UTC(2026, 10, 20, 0, 0, i)).toISOString(),
      }))
    }
    return auditDb({ sync: rows })
  }

  it('an older row of a quiet browser is found when filtering by browserId', async () => {
    const entries = await listAdminOperationsAudit(busyDb(), { browserId: 'b1' })
    expect(entries.map(e => e.id)).toEqual(['old-b1'])
  })

  it('an older row is found when filtering by action', async () => {
    const entries = await listAdminOperationsAudit(busyDb(), { action: 'sync_fail' })
    expect(entries.map(e => e.id)).toEqual(['old-b1'])
  })

  it('pages through everything with the cursor: no gaps, no duplicates, newest first', async () => {
    const db = busyDb()
    const seen: string[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      const page = await listAdminOperationsAuditPage(db, { limit: 100, before: cursor })
      seen.push(...page.entries.map(e => e.id))
      cursor = page.nextCursor ?? undefined
      pages++
    } while (cursor && pages < 10)
    expect(pages).toBe(4)
    expect(seen).toHaveLength(301)
    expect(new Set(seen).size).toBe(301)
    expect(seen[0]).toBe('n-299')
    expect(seen[seen.length - 1]).toBe('old-b1')
  })

  it('the last page carries no cursor', async () => {
    const page = await listAdminOperationsAuditPage(auditDb({ access: [accessRow()] }), { limit: 10 })
    expect(page.entries).toHaveLength(1)
    expect(page.nextCursor).toBeNull()
  })

  it('rows sharing a timestamp across tables are neither skipped nor repeated at a page boundary', async () => {
    const at = '2026-11-21T10:00:00.000Z'
    const db = auditDb({
      access: [accessRow({ id: 'a1', created_at: at }), accessRow({ id: 'a2', created_at: at })],
      metadata: [updateRow({ id: 'm1', created_at: at })],
      sync: [syncRow({ id: 's1', created_at: at })],
    })
    const first = await listAdminOperationsAuditPage(db, { limit: 2 })
    const second = await listAdminOperationsAuditPage(db, { limit: 2, before: first.nextCursor! })
    expect([...first.entries, ...second.entries].map(e => e.id).sort()).toEqual(['a1', 'a2', 'm1', 's1'])
    expect(second.nextCursor).toBeNull()
  })

  it('rejects a malformed cursor', async () => {
    await expect(listAdminOperationsAuditPage(auditDb(), { before: 'nonsense' })).rejects.toThrow(/cursor/i)
  })
})

describe('audit timestamps are one format', () => {
  it('a `YYYY-MM-DD HH:MM:SS` row sorts by its real time and is returned as ISO', async () => {
    const db = auditDb({
      // 同一天：旧格式的这条实际更早，按字符串比较却会排到 ISO 行之后（空格 < T）
      metadata: [updateRow({ id: 'm-early', created_at: '2026-11-21 08:00:00' })],
      access: [accessRow({ id: 'a-late', created_at: '2026-11-21T09:00:00.000Z' })],
      config: [updateRow({ id: 'c-latest', action: 'browser_config_update', created_at: '2026-11-21 10:00:00' })],
    })
    const entries = await listAdminOperationsAudit(db)
    expect(entries.map(e => e.id)).toEqual(['c-latest', 'a-late', 'm-early'])
    expect(entries.map(e => e.createdAt)).toEqual([
      '2026-11-21T10:00:00.000Z',
      '2026-11-21T09:00:00.000Z',
      '2026-11-21T08:00:00.000Z',
    ])
  })
})
