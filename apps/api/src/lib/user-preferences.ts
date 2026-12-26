import {
  mergeUserPreferences,
  parseUserPreferencesJson,
  sanitizeUserPreferences,
  withPreferenceDefaults,
  type ResolvedUserPreferences,
} from '@mb-browser/shared'

export async function getUserPreferences(
  db: D1Database,
  userId: string,
): Promise<ResolvedUserPreferences> {
  const row = await db
    .prepare('SELECT data FROM user_preferences WHERE user_id = ?')
    .bind(userId)
    .first<{ data: string }>()
  return withPreferenceDefaults(parseUserPreferencesJson(row?.data))
}

export async function patchUserPreferences(
  db: D1Database,
  userId: string,
  patch: Record<string, unknown>,
): Promise<ResolvedUserPreferences> {
  const sanitizedPatch = sanitizeUserPreferences(patch)
  const row = await db
    .prepare('SELECT data FROM user_preferences WHERE user_id = ?')
    .bind(userId)
    .first<{ data: string }>()
  const current = parseUserPreferencesJson(row?.data)
  const merged = mergeUserPreferences(current, sanitizedPatch)
  const json = JSON.stringify(merged)

  await db
    .prepare(
      `INSERT INTO user_preferences (user_id, data, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(user_id) DO UPDATE SET
         data = excluded.data,
         updated_at = excluded.updated_at`,
    )
    .bind(userId, json)
    .run()

  return withPreferenceDefaults(merged)
}
