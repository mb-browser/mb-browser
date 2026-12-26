import type {
  BrowserMetadataAuditEntry,
  BrowserMetadataPublic,
  BrowserTagSummary,
  UpdateBrowserMetadataInput,
} from '@mb-browser/shared'
import { computeChangedFields } from './browser-config.js'
import type { AuthActor } from './browser-config.js'
import { getBrowserGroupById, validateBrowserGroupId } from './browser-groups.js'
import {
  getTagsForBrowser,
  validateActiveTagIds,
} from './browser-tags.js'

export function metadataToAuditSnapshot(
  notes: string | null,
  tags: BrowserTagSummary[],
  groupId: string | null,
  groupName: string | null,
): Record<string, unknown> {
  return {
    notes,
    tags: tags.map(tag => tag.slug).sort(),
    groupId,
    groupName,
  }
}

async function loadGroupSummary(
  db: D1Database,
  groupId: string | null,
): Promise<{ groupId: string | null, groupName: string | null }> {
  if (!groupId)
    return { groupId: null, groupName: null }
  const group = await getBrowserGroupById(db, groupId)
  if (!group)
    return { groupId, groupName: null }
  return { groupId: group.id, groupName: group.name }
}

export async function getBrowserMetadata(
  db: D1Database,
  browserId: string,
): Promise<BrowserMetadataPublic | null> {
  const row = await db.prepare(
    `SELECT b.id, b.notes, b.group_id, b.updated_at, g.name AS group_name
     FROM browsers b
     LEFT JOIN browser_groups g ON g.id = b.group_id
     WHERE b.id = ?`,
  ).bind(browserId).first()
  if (!row)
    return null

  const tags = await getTagsForBrowser(db, browserId)
  return {
    browserId,
    notes: (row.notes as string | null) ?? null,
    groupId: (row.group_id as string | null) ?? null,
    groupName: (row.group_name as string | null) ?? null,
    tags,
    updatedAt: row.updated_at as string,
  }
}

export async function updateBrowserMetadata(
  db: D1Database,
  browserId: string,
  input: UpdateBrowserMetadataInput,
  actor: AuthActor,
  options?: { instanceId?: string },
): Promise<BrowserMetadataPublic> {
  const row = await db.prepare('SELECT * FROM browsers WHERE id = ?').bind(browserId).first()
  if (!row)
    throw new Error('Browser not found')

  const beforeTags = await getTagsForBrowser(db, browserId)
  const beforeGroup = await loadGroupSummary(db, (row.group_id as string | null) ?? null)
  const beforeAudit = metadataToAuditSnapshot(
    (row.notes as string | null) ?? null,
    beforeTags,
    beforeGroup.groupId,
    beforeGroup.groupName,
  )

  const sets: string[] = []
  const binds: unknown[] = []

  if (input.notes !== undefined) {
    sets.push('notes = ?')
    binds.push(input.notes)
  }

  if (input.groupId !== undefined) {
    if (input.groupId)
      await validateBrowserGroupId(db, input.groupId)
    sets.push('group_id = ?')
    binds.push(input.groupId)
  }

  if (sets.length > 0) {
    sets.push('updated_at = ?')
    binds.push(new Date().toISOString(), browserId)
    await db.prepare(
      `UPDATE browsers SET ${sets.join(', ')} WHERE id = ?`,
    ).bind(...binds).run()
  }

  if (input.tagIds !== undefined) {
    await validateActiveTagIds(db, input.tagIds)
    await db.prepare('DELETE FROM browser_tag_assignments WHERE browser_id = ?').bind(browserId).run()
    for (const tagId of input.tagIds) {
      await db.prepare(
        'INSERT INTO browser_tag_assignments (browser_id, tag_id) VALUES (?, ?)',
      ).bind(browserId, tagId).run()
    }
    if (sets.length === 0) {
      await db.prepare('UPDATE browsers SET updated_at = ? WHERE id = ?').bind(
        new Date().toISOString(),
        browserId,
      ).run()
    }
  }

  if (input.notes === undefined && input.tagIds === undefined && input.groupId === undefined)
    throw new Error('No metadata fields to update')

  const updated = await getBrowserMetadata(db, browserId)
  if (!updated)
    throw new Error('Browser not found')

  const afterAudit = metadataToAuditSnapshot(
    updated.notes,
    updated.tags,
    updated.groupId,
    updated.groupName,
  )
  const changedFields = computeChangedFields(beforeAudit, afterAudit)

  if (changedFields.length > 0) {
    await db.prepare(
      `INSERT INTO browser_metadata_audit (
        id, browser_id, browser_name, user_id, username, action, changed_fields_json,
        before_json, after_json, client, instance_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      browserId,
      (row.name as string | null) ?? '',
      actor.sub,
      actor.username,
      'metadata_update',
      JSON.stringify(changedFields),
      JSON.stringify(beforeAudit),
      JSON.stringify(afterAudit),
      input.client ?? null,
      options?.instanceId ?? null,
      // 显式写 ISO，不用列默认的 `YYYY-MM-DD HH:MM:SS`
      new Date().toISOString(),
    ).run()
  }

  return updated
}

export async function listBrowserMetadataAudit(
  db: D1Database,
  browserId: string,
  actor: AuthActor,
  limit = 50,
): Promise<BrowserMetadataAuditEntry[]> {
  const browser = await db.prepare('SELECT id FROM browsers WHERE id = ?').bind(browserId).first()
  if (!browser)
    return []

  const capped = Math.min(Math.max(limit, 1), 200)
  const query = actor.role === 'admin'
    ? `SELECT * FROM browser_metadata_audit WHERE browser_id = ? ORDER BY created_at DESC LIMIT ?`
    : `SELECT * FROM browser_metadata_audit WHERE browser_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT ?`

  const stmt = actor.role === 'admin'
    ? db.prepare(query).bind(browserId, capped)
    : db.prepare(query).bind(browserId, actor.sub, capped)

  const { results } = await stmt.all()
  return (results ?? []).map(rowToMetadataAuditEntry)
}

function rowToMetadataAuditEntry(row: Record<string, unknown>): BrowserMetadataAuditEntry {
  return {
    id: row.id as string,
    browserId: row.browser_id as string,
    userId: row.user_id as string,
    username: row.username as string,
    action: row.action as string,
    changedFields: JSON.parse(row.changed_fields_json as string) as string[],
    before: row.before_json ? JSON.parse(row.before_json as string) as Record<string, unknown> : null,
    after: row.after_json ? JSON.parse(row.after_json as string) as Record<string, unknown> : null,
    client: (row.client as string | null) ?? null,
    instanceId: (row.instance_id as string | null) ?? null,
    createdAt: row.created_at as string,
  }
}
