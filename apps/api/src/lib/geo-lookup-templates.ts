import type { GeoLookupTemplate } from '@mb-browser/shared'
import { parseFieldMapJson, parseLocaleMapJson } from '@mb-browser/shared'
import type { GeoLookupTemplateRow } from '../lib/geo-lookup-template.js'

export function rowToGeoLookupTemplate(row: GeoLookupTemplateRow): GeoLookupTemplate {
  return {
    id: row.id,
    name: row.name,
    isDefault: row.is_default === 1,
    url: row.url,
    method: row.method,
    headers: row.headers_json ? JSON.parse(row.headers_json) as Record<string, string> : {},
    fieldMap: parseFieldMapJson(row.field_map_json),
    localeMap: parseLocaleMapJson(row.locale_map_json),
    responseDataPath: row.response_data_path,
    successCodePath: row.success_code_path,
    successCodeValue: row.success_code_value,
  }
}

export async function getDefaultGeoLookupTemplate(db: D1Database): Promise<GeoLookupTemplate | null> {
  const row = await db.prepare(
    'SELECT * FROM geo_lookup_templates WHERE is_default = 1 LIMIT 1',
  ).first<GeoLookupTemplateRow>()
  if (!row)
    return null
  return rowToGeoLookupTemplate(row)
}

export async function getGeoLookupTemplateById(
  db: D1Database,
  id: string,
): Promise<GeoLookupTemplate | null> {
  const row = await db.prepare(
    'SELECT * FROM geo_lookup_templates WHERE id = ?',
  ).bind(id).first<GeoLookupTemplateRow>()
  if (!row)
    return null
  return rowToGeoLookupTemplate(row)
}

export async function resolveGeoLookupTemplate(
  db: D1Database,
  templateId: string | null,
): Promise<GeoLookupTemplate | null> {
  if (templateId)
    return getGeoLookupTemplateById(db, templateId)
  return getDefaultGeoLookupTemplate(db)
}
