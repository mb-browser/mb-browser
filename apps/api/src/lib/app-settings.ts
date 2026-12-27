import {
  DEFAULT_SESSION_MAX_AGE_SECONDS,
  DEFAULT_TOKEN_TTL_SECONDS,
  MAX_SESSION_MAX_AGE_SECONDS,
  MIN_SESSION_MAX_AGE_SECONDS,
  MAX_TOKEN_TTL_SECONDS,
  MIN_TOKEN_TTL_SECONDS,
  type AuthSettings,
  type AuthSettingsInput,
} from '@mb-browser/shared'
import { sqlDateTime } from './sql-time.js'

const TOKEN_TTL_KEY = 'token_ttl_seconds'
const SESSION_MAX_AGE_KEY = 'session_max_age_seconds'

export function clampSessionMaxAgeSeconds(value: number): number {
  if (!Number.isFinite(value))
    return DEFAULT_SESSION_MAX_AGE_SECONDS
  return Math.min(MAX_SESSION_MAX_AGE_SECONDS, Math.max(MIN_SESSION_MAX_AGE_SECONDS, Math.floor(value)))
}

/** 会话绝对上限；refresh 滑动续期不得超过 created_at + 该值。 */
export async function getSessionMaxAgeSeconds(db: D1Database): Promise<number> {
  const raw = await getAppSetting(db, SESSION_MAX_AGE_KEY)
  const parsed = raw ? Number.parseInt(raw, 10) : DEFAULT_SESSION_MAX_AGE_SECONDS
  return clampSessionMaxAgeSeconds(parsed)
}

export function clampTokenTtlSeconds(value: number): number {
  if (!Number.isFinite(value))
    return DEFAULT_TOKEN_TTL_SECONDS
  return Math.min(MAX_TOKEN_TTL_SECONDS, Math.max(MIN_TOKEN_TTL_SECONDS, Math.floor(value)))
}

export async function getAppSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .bind(key)
    .first<{ value: string }>()
  return row?.value ?? null
}

export async function setAppSetting(db: D1Database, key: string, value: string): Promise<void> {
  const now = new Date().toISOString()
  await db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(key, value, now).run()
}

export async function deleteAppSetting(db: D1Database, key: string): Promise<void> {
  await db.prepare('DELETE FROM app_settings WHERE key = ?').bind(key).run()
}

export async function getTokenTtlSeconds(db: D1Database): Promise<number> {
  const raw = await getAppSetting(db, TOKEN_TTL_KEY)
  const parsed = raw ? Number.parseInt(raw, 10) : DEFAULT_TOKEN_TTL_SECONDS
  return clampTokenTtlSeconds(parsed)
}

export async function getAuthSettings(db: D1Database): Promise<AuthSettings> {
  const tokenTtlSeconds = await getTokenTtlSeconds(db)
  return {
    tokenTtlSeconds,
    maxTokenTtlSeconds: MAX_TOKEN_TTL_SECONDS,
    defaultTokenTtlSeconds: DEFAULT_TOKEN_TTL_SECONDS,
    sessionMaxAgeSeconds: await getSessionMaxAgeSeconds(db),
    defaultSessionMaxAgeSeconds: DEFAULT_SESSION_MAX_AGE_SECONDS,
  }
}

export async function updateAuthSettings(db: D1Database, input: AuthSettingsInput): Promise<AuthSettings> {
  const tokenTtlSeconds = clampTokenTtlSeconds(input.tokenTtlSeconds)
  await setAppSetting(db, TOKEN_TTL_KEY, String(tokenTtlSeconds))
  if (input.sessionMaxAgeSeconds !== undefined)
    await setAppSetting(db, SESSION_MAX_AGE_KEY, String(clampSessionMaxAgeSeconds(input.sessionMaxAgeSeconds)))
  return getAuthSettings(db)
}

export function refreshTokenExpiresAt(ttlSeconds: number): string {
  return sqlDateTime(Date.now() + ttlSeconds * 1000)
}
