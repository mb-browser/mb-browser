export const MAX_TOKEN_TTL_SECONDS = 86_400
export const DEFAULT_TOKEN_TTL_SECONDS = 7_200
export const MIN_TOKEN_TTL_SECONDS = 300

/** 会话绝对上限（refresh 滑动续期不超过 created_at + 该值）。 */
export const DEFAULT_SESSION_MAX_AGE_SECONDS = 30 * 86_400
export const MIN_SESSION_MAX_AGE_SECONDS = 86_400
export const MAX_SESSION_MAX_AGE_SECONDS = 365 * 86_400

export interface AuthSettings {
  tokenTtlSeconds: number
  maxTokenTtlSeconds: number
  defaultTokenTtlSeconds: number
  /** 会话绝对上限（秒）。 */
  sessionMaxAgeSeconds: number
  defaultSessionMaxAgeSeconds: number
}

export interface AuthSettingsInput {
  tokenTtlSeconds: number
  /** 省略则不修改。 */
  sessionMaxAgeSeconds?: number
}
