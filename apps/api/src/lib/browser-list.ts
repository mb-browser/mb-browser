import type { BrowserListFilters, BrowserListScope } from '@mb-browser/shared'
import type { AuthActor } from './browser-config.js'
import {
  capabilitiesForAccessRole,
  getSharedBrowserIds,
  resolveBrowserAccessRole,
} from './browser-access.js'
import { getTagsForBrowsers } from './browser-tags.js'
import { rowToBrowser } from './browser-row.js'

const SCOPES = new Set<BrowserListScope>(['mine', 'shared', 'pool', 'all'])

export function parseBrowserListFilters(query: {
  groupId?: string
  tagId?: string
  ungrouped?: string
  scope?: string
}): BrowserListFilters {
  const filters: BrowserListFilters = {}
  const groupId = query.groupId?.trim()
  const tagId = query.tagId?.trim()
  if (groupId)
    filters.groupId = groupId
  if (tagId)
    filters.tagId = tagId
  if (query.ungrouped === '1' || query.ungrouped === 'true')
    filters.ungrouped = true
  const scope = query.scope?.trim() as BrowserListScope | undefined
  if (scope && SCOPES.has(scope))
    filters.scope = scope
  return filters
}

/**
 * ADR-018：列表可见性在 SQL 完成。
 * 非 Admin 默认 mine + shared + pool；Admin 默认 all。
 */
export function buildBrowserListSql(
  filters: BrowserListFilters,
  actor?: Pick<AuthActor, 'sub' | 'role'>,
): {
  sql: string
  binds: unknown[]
} {
  const binds: unknown[] = []
  const joins: string[] = [
    'LEFT JOIN browser_groups g ON g.id = b.group_id',
    'LEFT JOIN users u ON u.id = b.owner_user_id',
  ]
  const where: string[] = []

  if (filters.tagId) {
    joins.push('INNER JOIN browser_tag_assignments pta ON pta.browser_id = b.id')
    where.push('pta.tag_id = ?')
    binds.push(filters.tagId)
  }

  if (filters.ungrouped)
    where.push('b.group_id IS NULL')
  else if (filters.groupId) {
    where.push('b.group_id = ?')
    binds.push(filters.groupId)
  }

  if (actor) {
    const scope = filters.scope ?? (actor.role === 'admin' ? 'all' : undefined)
    if (actor.role === 'admin') {
      if (scope === 'mine') {
        where.push('b.owner_user_id = ?')
        binds.push(actor.sub)
      }
      else if (scope === 'shared') {
        where.push(`EXISTS (SELECT 1 FROM browser_shares s WHERE s.browser_id = b.id AND s.user_id = ?)`)
        binds.push(actor.sub)
      }
      else if (scope === 'pool') {
        where.push('b.owner_user_id IS NULL')
      }
      // scope === 'all' / undefined：Admin 全量
    }
    else if (scope === 'mine') {
      where.push('b.owner_user_id = ?')
      binds.push(actor.sub)
    }
    else if (scope === 'shared') {
      where.push(`b.owner_user_id IS NOT NULL
        AND b.owner_user_id != ?
        AND EXISTS (SELECT 1 FROM browser_shares s WHERE s.browser_id = b.id AND s.user_id = ?)`)
      binds.push(actor.sub, actor.sub)
    }
    else if (scope === 'pool') {
      where.push('b.owner_user_id IS NULL')
    }
    else {
      where.push(`(b.owner_user_id = ?
        OR b.owner_user_id IS NULL
        OR EXISTS (SELECT 1 FROM browser_shares s WHERE s.browser_id = b.id AND s.user_id = ?))`)
      binds.push(actor.sub, actor.sub)
    }
  }

  const whereClause = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''
  const sql = `SELECT DISTINCT b.*, g.name AS group_name, u.username AS owner_username
     FROM browsers b
     ${joins.join('\n     ')}${whereClause}
     ORDER BY b.created_at DESC`

  return { sql, binds }
}

export async function listBrowsersFiltered(
  db: D1Database,
  filters: BrowserListFilters = {},
  actor: Pick<AuthActor, 'sub' | 'role'>,
): Promise<ReturnType<typeof rowToBrowser>[]> {
  const { sql, binds } = buildBrowserListSql(filters, actor)
  const { results } = await db.prepare(sql).bind(...binds).all()
  const rows = (results ?? []) as Record<string, unknown>[]
  const browserIds = rows.map(row => row.id as string)
  const [tagMap, sharedIds] = await Promise.all([
    getTagsForBrowsers(db, browserIds),
    actor.role !== 'admin' ? getSharedBrowserIds(db, actor.sub) : Promise.resolve(new Set<string>()),
  ])

  return rows.flatMap((row) => {
    const ownerUserId = (row.owner_user_id as string | null) ?? null
    const role = resolveBrowserAccessRole({
      actor,
      ownerUserId,
      sharedWithActor: sharedIds.has(row.id as string),
    })
    if (role === 'none')
      return []

    return [rowToBrowser(
      row,
      tagMap.get(row.id as string) ?? [],
      null,
      {
        ownerUserId,
        ownerUsername: (row.owner_username as string | null) ?? null,
        isPool: ownerUserId === null,
        accessRole: role,
        capabilities: capabilitiesForAccessRole(role),
      },
    )]
  })
}
