import type { LaunchErrorCode } from '@mb-browser/shared'

export type GeoLookupErrorCode = Extract<LaunchErrorCode, 'geo_lookup_failed' | 'geo_timezone_unavailable'>

/** geo 解析失败带稳定 code，Desktop 据此给出具体文案而不是「操作失败」。 */
export class GeoLookupError extends Error {
  constructor(message: string, readonly code: GeoLookupErrorCode, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'GeoLookupError'
  }
}
