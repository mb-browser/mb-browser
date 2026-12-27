import { chunkedIn } from './d1-chunk.js'
import type {
  BrowserPlatform,
  BrowserTagDefinition,
  BrowserTagDefinitionInput,
  BrowserTagDefinitionUpdateInput,
  BrowserTagSummary,
} from '@mb-browser/shared'
import {
  DEFAULT_PLATFORM_TAG_DEFINITIONS,
  isBrowserPlatform,
  PLATFORM_TAG_SLUGS,
} from '@mb-browser/shared'
import { ensureDefaultPlatformTags } from './seed.js'
import { sqlDateTime } from './sql-time.js'

export interface BrowserTagDefinitionRow {
  id: string
  slug: string
  label: string
  color: string | null
  sort_order: number
  is_active: number
  created_at: string
  updated_at: string
}

export function normalizeTagSlug(slug: string): string {
  const normalized = slug.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '')
  if (!normalized)
    throw new Error('Invalid tag slug')
  return normalized
}

export function rowToTagDefinition(row: BrowserTagDefinitionRow & { browser_count?: number | null }): BrowserTagDefinition {
  return {
    id: row.id,
    slug: row.slug,
    label: row.label,
    color: row.color,
    sortOrder: row.sort_order,
    isActive: row.is_active === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    browserCount: row.browser_count == null ? undefined : Number(row.browser_count),
  }
}

export function rowToTagSummary(row: BrowserTagDefinitionRow): BrowserTagSummary {
  return {
    id: row.id,
    slug: row.slug,
    label: row.label,
    color: row.color,
  }
}

export async function listActiveTagDefinitions(db: D1Database): Promise<BrowserTagSummary[]> {
  const { results } = await db.prepare(
    `SELECT id, slug, label, color, sort_order, is_active, created_at, updated_at
     FROM browser_tag_definitions
     WHERE is_active = 1
     ORDER BY sort_order ASC, label ASC`,
  ).all<BrowserTagDefinitionRow>()
  return (results ?? []).map(row => rowToTagSummary(row))
}

export async function listAllTagDefinitions(db: D1Database): Promise<BrowserTagDefinition[]> {
  const { results } = await db.prepare(
    `SELECT td.*, COUNT(pta.browser_id) AS browser_count
     FROM browser_tag_definitions td
     LEFT JOIN browser_tag_assignments pta ON pta.tag_id = td.id
     GROUP BY td.id
     ORDER BY td.sort_order ASC, td.label ASC`,
  ).all()
  return (results ?? []).map(row => rowToTagDefinition(row as unknown as BrowserTagDefinitionRow & { browser_count: number }))
}

export async function countBrowsersWithTag(db: D1Database, tagId: string): Promise<number> {
  const row = await db.prepare(
    'SELECT COUNT(*) AS count FROM browser_tag_assignments WHERE tag_id = ?',
  ).bind(tagId).first<{ count: number }>()
  return row?.count ?? 0
}

export async function getTagDefinitionById(
  db: D1Database,
  id: string,
): Promise<BrowserTagDefinition | null> {
  const row = await db.prepare('SELECT * FROM browser_tag_definitions WHERE id = ?').bind(id).first<BrowserTagDefinitionRow>()
  if (!row)
    return null
  return rowToTagDefinition(row)
}

export async function ensureTagDefinitionBySlug(
  db: D1Database,
  slug: string,
  label: string,
  options?: { id?: string, color?: string | null, sortOrder?: number },
): Promise<string> {
  const existing = await db.prepare(
    'SELECT id FROM browser_tag_definitions WHERE slug = ?',
  ).bind(slug).first<{ id: string }>()
  if (existing)
    return existing.id

  const id = options?.id ?? crypto.randomUUID()
  await db.prepare(
    `INSERT INTO browser_tag_definitions (id, slug, label, color, sort_order, is_active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
  ).bind(
    id,
    slug,
    label,
    options?.color ?? null,
    options?.sortOrder ?? 900,
    sqlDateTime(),
    sqlDateTime(),
  ).run()
  return id
}

export async function createTagDefinition(
  db: D1Database,
  input: BrowserTagDefinitionInput,
): Promise<BrowserTagDefinition> {
  const slug = normalizeTagSlug(input.slug)
  const label = input.label.trim()
  if (!label)
    throw new Error('Tag label is required')

  const existing = await db.prepare('SELECT id FROM browser_tag_definitions WHERE slug = ?').bind(slug).first()
  if (existing)
    throw new Error('Tag slug already exists')

  const id = crypto.randomUUID()
  const now = new Date().toISOString()
  await db.prepare(
    `INSERT INTO browser_tag_definitions (
      id, slug, label, color, sort_order, is_active, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    slug,
    label,
    input.color ?? null,
    input.sortOrder ?? 0,
    input.isActive === false ? 0 : 1,
    now,
    now,
  ).run()

  const created = await getTagDefinitionById(db, id)
  if (!created)
    throw new Error('Failed to create tag')
  return created
}

export async function updateTagDefinition(
  db: D1Database,
  id: string,
  input: BrowserTagDefinitionUpdateInput,
): Promise<BrowserTagDefinition | null> {
  const existing = await getTagDefinitionById(db, id)
  if (!existing)
    return null

  const sets: string[] = []
  const binds: unknown[] = []

  if (input.label !== undefined) {
    sets.push('label = ?')
    binds.push(input.label.trim())
  }
  if (input.color !== undefined) {
    sets.push('color = ?')
    binds.push(input.color)
  }
  if (input.sortOrder !== undefined) {
    sets.push('sort_order = ?')
    binds.push(input.sortOrder)
  }
  if (input.isActive !== undefined) {
    sets.push('is_active = ?')
    binds.push(input.isActive ? 1 : 0)
  }

  if (sets.length === 0)
    return existing

  sets.push('updated_at = ?')
  binds.push(new Date().toISOString(), id)

  await db.prepare(
    `UPDATE browser_tag_definitions SET ${sets.join(', ')} WHERE id = ?`,
  ).bind(...binds).run()

  return getTagDefinitionById(db, id)
}

export async function softDeleteTagDefinition(db: D1Database, id: string): Promise<boolean> {
  const updated = await updateTagDefinition(db, id, { isActive: false })
  return updated != null
}

export async function getTagsForBrowsers(
  db: D1Database,
  browserIds: string[],
): Promise<Map<string, BrowserTagSummary[]>> {
  const map = new Map<string, BrowserTagSummary[]>()
  if (browserIds.length === 0)
    return map

  for (const browserId of browserIds)
    map.set(browserId, [])

  // 按块查询；同一 Browser 的标签总在同一块内，块内排序即可保持每个 Browser 的标签顺序
  const results = await chunkedIn(db, [...new Set(browserIds)], (placeholders, chunk) => db.prepare(
    `SELECT pta.browser_id, td.id, td.slug, td.label, td.color, td.sort_order, td.is_active, td.created_at, td.updated_at
     FROM browser_tag_assignments pta
     INNER JOIN browser_tag_definitions td ON td.id = pta.tag_id
     WHERE pta.browser_id IN (${placeholders})
       AND td.is_active = 1
     ORDER BY td.sort_order ASC, td.label ASC`,
  ).bind(...chunk))

  for (const row of results) {
    const browserId = row.browser_id as string
    const tags = map.get(browserId) ?? []
    tags.push(rowToTagSummary(row as unknown as BrowserTagDefinitionRow))
    map.set(browserId, tags)
  }

  return map
}

export async function getTagsForBrowser(
  db: D1Database,
  browserId: string,
): Promise<BrowserTagSummary[]> {
  const map = await getTagsForBrowsers(db, [browserId])
  return map.get(browserId) ?? []
}

function platformTagDefinition(platform: BrowserPlatform) {
  const slug = PLATFORM_TAG_SLUGS[platform]
  const seeded = DEFAULT_PLATFORM_TAG_DEFINITIONS.find(def => def.slug === slug)
  return {
    slug,
    label: seeded?.label ?? `Platform: ${platform}`,
    id: seeded?.id,
    color: seeded?.color ?? null,
    sortOrder: seeded?.sortOrder,
  }
}

/** Browser 首次客户端启动且尚无平台标签时分配 platform:*（ADR-014）。 */
export async function ensureBrowserPlatformTagOnLaunch(
  db: D1Database,
  browserId: string,
  platform: string,
): Promise<void> {
  if (!isBrowserPlatform(platform))
    return

  const browser = await db.prepare('SELECT id FROM browsers WHERE id = ?').bind(browserId).first()
  if (!browser)
    return

  await ensureDefaultPlatformTags(db)

  const tags = await getTagsForBrowser(db, browserId)
  if (tags.some(tag => tag.slug.startsWith('platform:')))
    return

  const def = platformTagDefinition(platform)
  const tagId = await ensureTagDefinitionBySlug(db, def.slug, def.label, {
    id: def.id,
    color: def.color,
    sortOrder: def.sortOrder,
  })

  const existing = await db.prepare(
    'SELECT 1 AS ok FROM browser_tag_assignments WHERE browser_id = ? AND tag_id = ?',
  ).bind(browserId, tagId).first()
  if (existing)
    return

  await db.prepare(
    `INSERT INTO browser_tag_assignments (browser_id, tag_id)
     VALUES (?, ?)`,
  ).bind(browserId, tagId).run()

  await db.prepare(
    `UPDATE browsers SET updated_at = ? WHERE id = ?`,
  ).bind(sqlDateTime(), browserId).run()
}

export async function validateActiveTagIds(db: D1Database, tagIds: string[]): Promise<void> {
  if (tagIds.length === 0)
    return

  const unique = [...new Set(tagIds)]
  const results = await chunkedIn(db, unique, (placeholders, chunk) => db.prepare(
    `SELECT id FROM browser_tag_definitions WHERE id IN (${placeholders}) AND is_active = 1`,
  ).bind(...chunk))

  if (results.length !== unique.length)
    throw new Error('One or more tag IDs are invalid or inactive')
}
