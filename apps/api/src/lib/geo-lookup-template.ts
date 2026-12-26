export type {
  GeoLookupFieldMap,
  ParsedGeoLookup,
} from '@mb-browser/shared'
export {
  parseFieldMapJson,
  parseGeoLookupResponse,
  parseLocaleMapJson,
  normalizeGeoLookupFieldPath,
} from '@mb-browser/shared'

export interface GeoLookupTemplateRow {
  id: string
  name: string
  is_default: number
  url: string
  method: string
  headers_json: string | null
  field_map_json: string
  locale_map_json: string | null
  response_data_path: string | null
  success_code_path: string | null
  success_code_value: string | null
}
