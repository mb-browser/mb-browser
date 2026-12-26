import type { GeoLookupTemplate, GeoLookupTemplateInput, GeoLookupTemplateUpdateInput } from '@mb-browser/shared'
import {
  getGeoLookupTemplateById,
  rowToGeoLookupTemplate,
} from './geo-lookup-templates.js'
import type { GeoLookupTemplateRow } from './geo-lookup-template.js'

async function clearDefaultFlag(db: D1Database): Promise<void> {
  await db.prepare('UPDATE geo_lookup_templates SET is_default = 0 WHERE is_default = 1').run()
}

function serializeHeaders(headers: Record<string, string> | null | undefined): string | null {
  if (!headers || Object.keys(headers).length === 0)
    return null
  return JSON.stringify(headers)
}

export async function listGeoLookupTemplates(db: D1Database): Promise<GeoLookupTemplate[]> {
  const { results } = await db.prepare(
    'SELECT * FROM geo_lookup_templates ORDER BY is_default DESC, name ASC',
  ).all<GeoLookupTemplateRow>()
  return (results ?? []).map(row => rowToGeoLookupTemplate(row))
}

export async function createGeoLookupTemplate(
  db: D1Database,
  input: GeoLookupTemplateInput,
): Promise<GeoLookupTemplate> {
  const id = input.id?.trim() || crypto.randomUUID()
  const name = input.name.trim()
  const url = input.url.trim()
  if (!name || !url)
    throw new Error('Name and URL are required')

  const existing = await db.prepare('SELECT id FROM geo_lookup_templates WHERE id = ?').bind(id).first()
  if (existing)
    throw new Error('Template ID already exists')

  if (input.isDefault)
    await clearDefaultFlag(db)

  const now = new Date().toISOString()
  await db.prepare(
    `INSERT INTO geo_lookup_templates (
      id, name, is_default, url, method, headers_json, field_map_json, locale_map_json,
      response_data_path, success_code_path, success_code_value,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    name,
    input.isDefault ? 1 : 0,
    url,
    (input.method ?? 'GET').toUpperCase(),
    serializeHeaders(input.headers),
    JSON.stringify(input.fieldMap),
    input.localeMap ? JSON.stringify(input.localeMap) : null,
    input.responseDataPath?.trim() || null,
    input.successCodePath?.trim() || null,
    input.successCodeValue?.trim() || null,
    now,
    now,
  ).run()

  const created = await getGeoLookupTemplateById(db, id)
  if (!created)
    throw new Error('Failed to create template')
  return created
}

export async function updateGeoLookupTemplate(
  db: D1Database,
  id: string,
  input: GeoLookupTemplateUpdateInput,
): Promise<GeoLookupTemplate> {
  const existing = await getGeoLookupTemplateById(db, id)
  if (!existing)
    throw new Error('Template not found')

  if (input.isDefault)
    await clearDefaultFlag(db)

  const sets: string[] = []
  const binds: unknown[] = []

  if (input.name !== undefined) {
    sets.push('name = ?')
    binds.push(input.name.trim())
  }
  if (input.isDefault !== undefined) {
    sets.push('is_default = ?')
    binds.push(input.isDefault ? 1 : 0)
  }
  if (input.url !== undefined) {
    sets.push('url = ?')
    binds.push(input.url.trim())
  }
  if (input.method !== undefined) {
    sets.push('method = ?')
    binds.push(input.method.toUpperCase())
  }
  if (input.headers !== undefined) {
    sets.push('headers_json = ?')
    binds.push(serializeHeaders(input.headers ?? undefined))
  }
  if (input.fieldMap !== undefined) {
    sets.push('field_map_json = ?')
    binds.push(JSON.stringify(input.fieldMap))
  }
  if (input.localeMap !== undefined) {
    sets.push('locale_map_json = ?')
    binds.push(input.localeMap ? JSON.stringify(input.localeMap) : null)
  }
  if (input.responseDataPath !== undefined) {
    sets.push('response_data_path = ?')
    binds.push(input.responseDataPath?.trim() || null)
  }
  if (input.successCodePath !== undefined) {
    sets.push('success_code_path = ?')
    binds.push(input.successCodePath?.trim() || null)
  }
  if (input.successCodeValue !== undefined) {
    sets.push('success_code_value = ?')
    binds.push(input.successCodeValue?.trim() || null)
  }

  if (sets.length === 0)
    return existing

  sets.push('updated_at = ?')
  binds.push(new Date().toISOString(), id)

  await db.prepare(
    `UPDATE geo_lookup_templates SET ${sets.join(', ')} WHERE id = ?`,
  ).bind(...binds).run()

  const updated = await getGeoLookupTemplateById(db, id)
  if (!updated)
    throw new Error('Failed to update template')
  return updated
}

export async function deleteGeoLookupTemplate(db: D1Database, id: string): Promise<void> {
  const existing = await getGeoLookupTemplateById(db, id)
  if (!existing)
    throw new Error('Template not found')
  if (existing.isDefault)
    throw new Error('Cannot delete the default template')

  const refs = await db.prepare(
    'SELECT COUNT(*) as count FROM browsers WHERE geo_lookup_template_id = ?',
  ).bind(id).first<{ count: number }>()
  if (refs && refs.count > 0)
    throw new Error('Template is referenced by browsers')

  await db.prepare('DELETE FROM geo_lookup_templates WHERE id = ?').bind(id).run()
}
