import { chunkedIn } from './d1-chunk.js'
import type {
  BrowserGroup,
  BrowserGroupInput,
  BrowserGroupSummary,
  BrowserGroupUpdateInput,
} from '@mb-browser/shared'

export interface BrowserGroupRow {
  id: string
  name: string
  description: string | null
  sort_order: number
  created_at: string
  updated_at: string
}

export function rowToBrowserGroup(row: BrowserGroupRow & { browser_count?: number | null }): BrowserGroup {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    browserCount: row.browser_count == null ? undefined : Number(row.browser_count),
  }
}

export function rowToBrowserGroupSummary(row: BrowserGroupRow): BrowserGroupSummary {
  return {
    id: row.id,
    name: row.name,
  }
}

function normalizeGroupName(name: string): string {
  const trimmed = name.trim()
  if (!trimmed)
    throw new Error('Group name is required')
  return trimmed
}

export async function listBrowserGroups(db: D1Database): Promise<BrowserGroupSummary[]> {
  const { results } = await db.prepare(
    `SELECT id, name, description, sort_order, created_at, updated_at
     FROM browser_groups
     ORDER BY sort_order ASC, name ASC`,
  ).all<BrowserGroupRow>()
  return (results ?? []).map(row => rowToBrowserGroupSummary(row))
}

export async function listAllBrowserGroups(db: D1Database): Promise<BrowserGroup[]> {
  const { results } = await db.prepare(
    `SELECT g.*, COUNT(b.id) AS browser_count
     FROM browser_groups g
     LEFT JOIN browsers b ON b.group_id = g.id
     GROUP BY g.id
     ORDER BY g.sort_order ASC, g.name ASC`,
  ).all()
  return (results ?? []).map(row => rowToBrowserGroup(row as unknown as BrowserGroupRow & { browser_count: number }))
}

export async function countBrowsersInGroup(db: D1Database, groupId: string): Promise<number> {
  const row = await db.prepare(
    'SELECT COUNT(*) AS count FROM browsers WHERE group_id = ?',
  ).bind(groupId).first<{ count: number }>()
  return row?.count ?? 0
}

export async function getBrowserGroupById(
  db: D1Database,
  id: string,
): Promise<BrowserGroup | null> {
  const row = await db.prepare('SELECT * FROM browser_groups WHERE id = ?').bind(id).first<BrowserGroupRow>()
  if (!row)
    return null
  return rowToBrowserGroup(row)
}

export async function createBrowserGroup(
  db: D1Database,
  input: BrowserGroupInput,
): Promise<BrowserGroup> {
  const name = normalizeGroupName(input.name)
  const existing = await db.prepare('SELECT id FROM browser_groups WHERE name = ?').bind(name).first()
  if (existing)
    throw new Error('Group name already exists')

  const id = crypto.randomUUID()
  const now = new Date().toISOString()
  await db.prepare(
    `INSERT INTO browser_groups (id, name, description, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    name,
    input.description ?? null,
    input.sortOrder ?? 0,
    now,
    now,
  ).run()

  const created = await getBrowserGroupById(db, id)
  if (!created)
    throw new Error('Failed to create group')
  return created
}

export async function updateBrowserGroup(
  db: D1Database,
  id: string,
  input: BrowserGroupUpdateInput,
): Promise<BrowserGroup | null> {
  const existing = await getBrowserGroupById(db, id)
  if (!existing)
    return null

  const sets: string[] = []
  const binds: unknown[] = []

  if (input.name !== undefined) {
    const name = normalizeGroupName(input.name)
    const conflict = await db.prepare(
      'SELECT id FROM browser_groups WHERE name = ? AND id != ?',
    ).bind(name, id).first()
    if (conflict)
      throw new Error('Group name already exists')
    sets.push('name = ?')
    binds.push(name)
  }
  if (input.description !== undefined) {
    sets.push('description = ?')
    binds.push(input.description)
  }
  if (input.sortOrder !== undefined) {
    sets.push('sort_order = ?')
    binds.push(input.sortOrder)
  }

  if (sets.length === 0)
    return existing

  sets.push('updated_at = ?')
  binds.push(new Date().toISOString(), id)

  await db.prepare(
    `UPDATE browser_groups SET ${sets.join(', ')} WHERE id = ?`,
  ).bind(...binds).run()

  return getBrowserGroupById(db, id)
}

export async function deleteBrowserGroup(db: D1Database, id: string): Promise<boolean> {
  const result = await db.prepare('DELETE FROM browser_groups WHERE id = ?').bind(id).run()
  return result.meta.changes > 0
}

export async function validateBrowserGroupId(db: D1Database, groupId: string | null): Promise<void> {
  if (!groupId)
    return
  const row = await db.prepare('SELECT id FROM browser_groups WHERE id = ?').bind(groupId).first()
  if (!row)
    throw new Error('Browser group not found')
}

export async function getGroupNamesForBrowsers(
  db: D1Database,
  browserIds: string[],
): Promise<Map<string, BrowserGroupSummary>> {
  const map = new Map<string, BrowserGroupSummary>()
  if (browserIds.length === 0)
    return map

  const results = await chunkedIn(db, [...new Set(browserIds)], (placeholders, chunk) => db.prepare(
    `SELECT b.id AS browser_id, g.id, g.name
     FROM browsers b
     LEFT JOIN browser_groups g ON g.id = b.group_id
     WHERE b.id IN (${placeholders}) AND g.id IS NOT NULL`,
  ).bind(...chunk))

  for (const row of results) {
    map.set(row.browser_id as string, {
      id: row.id as string,
      name: row.name as string,
    })
  }
  return map
}
