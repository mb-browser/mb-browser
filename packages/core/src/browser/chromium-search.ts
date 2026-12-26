import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export type SearchRegion = 'cn' | 'global'

export interface ManagedSearchEngine {
  shortName: string
  keyword: string
  faviconUrl: string
  url: string
  suggestUrl: string
  newTabUrl: string
  imageUrl: string
}

/** CloakBrowser 去品牌后内置占位；prepopulate_id=1 为「无 Preferences 时」的默认引擎槽。 */
const NO_SEARCH_MARKERS = {
  keyword: 'nosearch',
  shortName: 'No Search',
  prepopulateId: 1,
  url: 'http://{searchTerms}',
} as const

const LOCAL_TEST_POLICIES_KEY = 'local_test_policies_for_next_startup'

/** Secure Preferences 里会拦截手写搜索 / 会话恢复的 HMAC 键。 */
const SEARCH_RELATED_SECURE_MAC_KEYS = [
  'default_search_provider_data',
  'search_provider_overrides',
  'search_provider_overrides_encrypted_hash',
  'session',
] as const

export function managedSearchEngineForRegion(region: SearchRegion): ManagedSearchEngine {
  if (region === 'cn') {
    return {
      shortName: '百度',
      keyword: 'mb-baidu',
      faviconUrl: 'https://www.baidu.com/favicon.ico',
      url: 'https://www.baidu.com/s?wd={searchTerms}',
      suggestUrl: 'https://suggestion.baidu.com/su?wd={searchTerms}&ie=utf-8',
      newTabUrl: 'https://www.baidu.com/',
      imageUrl: '',
    }
  }

  return {
    shortName: 'Google',
    keyword: 'mb-google',
    faviconUrl: 'https://www.google.com/favicon.ico',
    url: 'https://www.google.com/search?q={searchTerms}',
    suggestUrl: 'https://www.google.com/complete/search?client=chrome&q={searchTerms}',
    newTabUrl: 'https://www.google.com/',
    imageUrl: 'https://www.google.com/searchbyimage/upload',
  }
}

export function isNoSearchUrl(url: string | null | undefined): boolean {
  if (!url)
    return false
  return url === NO_SEARCH_MARKERS.url || url === 'http://{searchTerms}/'
}

export function buildDefaultSearchPolicies(region: SearchRegion): Record<string, unknown> {
  const engine = managedSearchEngineForRegion(region)
  return {
    DefaultSearchProviderEnabled: true,
    DefaultSearchProviderName: engine.shortName,
    DefaultSearchProviderKeyword: engine.keyword,
    DefaultSearchProviderSearchURL: engine.url,
    DefaultSearchProviderSuggestURL: engine.suggestUrl,
    DefaultSearchProviderNewTabURL: engine.newTabUrl,
    DefaultSearchProviderIconURL: engine.faviconUrl,
  }
}

/**
 * 写入 Chromium Local State 的 local_test_policies_for_next_startup。
 * ⚠️ CloakBrowser 构建下会触发 SIGTRAP 崩溃，生产路径禁止调用；仅保留给隔离实验。
 */
export async function writeLocalTestSearchPolicies(
  browserDir: string,
  region: SearchRegion,
): Promise<void> {
  await mkdir(browserDir, { recursive: true })
  const path = join(browserDir, 'Local State')
  let state: Record<string, unknown> = {}
  try {
    state = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  }
  catch {
    // 首次启动
  }

  state[LOCAL_TEST_POLICIES_KEY] = JSON.stringify(buildDefaultSearchPolicies(region))
  await writeFile(path, JSON.stringify(state), 'utf8')
}

/** 清除会让 CloakBrowser SIGTRAP 的 local_test_policies 键。 */
export async function clearLocalTestSearchPolicies(browserDir: string): Promise<'cleared' | 'missing'> {
  const path = join(browserDir, 'Local State')
  let state: Record<string, unknown>
  try {
    state = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  }
  catch {
    return 'missing'
  }
  if (!(LOCAL_TEST_POLICIES_KEY in state))
    return 'missing'
  delete state[LOCAL_TEST_POLICIES_KEY]
  await writeFile(path, JSON.stringify(state), 'utf8')
  return 'cleared'
}

/**
 * 仅去掉搜索/会话相关 HMAC（并丢掉 super_mac）。
 * Preferences 仍可能被 reset；主强制力靠 local_test_policies + Web Data prepopulate_id=1。
 */
export async function untrackSecureSearchPreferences(defaultDir: string): Promise<'updated' | 'missing'> {
  const path = join(defaultDir, 'Secure Preferences')
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  }
  catch {
    return 'missing'
  }

  let secure: Record<string, unknown>
  try {
    secure = JSON.parse(raw) as Record<string, unknown>
  }
  catch {
    await rm(path, { force: true }).catch(() => {})
    await rm(join(defaultDir, 'Secure Preferences.bak'), { force: true }).catch(() => {})
    return 'updated'
  }

  const protection = (secure.protection && typeof secure.protection === 'object'
    ? { ...(secure.protection as Record<string, unknown>) }
    : {}) as { macs?: Record<string, unknown>, super_mac?: unknown }

  const macs = { ...(protection.macs && typeof protection.macs === 'object' ? protection.macs : {}) }
  let changed = false
  for (const key of SEARCH_RELATED_SECURE_MAC_KEYS) {
    if (key in macs) {
      delete macs[key]
      changed = true
    }
  }
  if ('super_mac' in protection) {
    delete protection.super_mac
    changed = true
  }
  protection.macs = macs
  secure.protection = protection

  if ('default_search_provider_data' in secure) {
    delete secure.default_search_provider_data
    changed = true
  }

  if (!changed)
    return 'updated'

  await writeFile(path, JSON.stringify(secure), 'utf8')
  await rm(join(defaultDir, 'Secure Preferences.bak'), { force: true }).catch(() => {})
  return 'updated'
}

/** @deprecated 保留给测试 */
export async function clearChromiumSecurePreferences(defaultDir: string): Promise<void> {
  for (const name of ['Secure Preferences', 'Secure Preferences.bak']) {
    await rm(join(defaultDir, name), { force: true }).catch(() => {})
  }
}

export type WebDataSearchResult = 'patched' | 'unchanged' | 'skipped' | 'missing'

/**
 * 把 Web Data 默认槽（prepopulate_id=1 / No Search）改成托管引擎，并保持 prepopulate_id=1。
 * 若改成 0，Chromium 启动会再插入一条真正的 No Search，默认又落回去。
 */
export async function ensureWebDataDefaultSearch(
  defaultDir: string,
  region: SearchRegion,
): Promise<WebDataSearchResult> {
  const webDataPath = join(defaultDir, 'Web Data')
  try {
    await access(webDataPath)
  }
  catch {
    return 'missing'
  }

  const engine = managedSearchEngineForRegion(region)
  const now = Math.floor(Date.now() / 1000)
  const syncGuid = randomUUID()

  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(webDataPath)
  try {
    const table = db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'keywords'`,
    ).get()
    if (!table)
      return 'skipped'

    const existing = db.prepare(`
      SELECT id, url, keyword, short_name, prepopulate_id
      FROM keywords
      WHERE prepopulate_id = ?
         OR keyword = ?
         OR short_name = ?
         OR keyword IN ('mb-google', 'mb-baidu')
         OR url = ?
      ORDER BY
        CASE
          WHEN prepopulate_id = 1 THEN 0
          WHEN keyword = 'nosearch' THEN 1
          WHEN url = 'http://{searchTerms}' THEN 2
          WHEN keyword IN ('mb-google', 'mb-baidu') THEN 3
          ELSE 4
        END
      LIMIT 1
    `).get(
      NO_SEARCH_MARKERS.prepopulateId,
      NO_SEARCH_MARKERS.keyword,
      NO_SEARCH_MARKERS.shortName,
      NO_SEARCH_MARKERS.url,
    ) as {
      id: number
      url: string
      keyword: string
      short_name: string
      prepopulate_id: number
    } | undefined

    let result: WebDataSearchResult = 'unchanged'

    if (existing
      && existing.url === engine.url
      && existing.keyword === engine.keyword
      && existing.short_name === engine.shortName
      && existing.prepopulate_id === NO_SEARCH_MARKERS.prepopulateId) {
      result = 'unchanged'
    }
    else if (existing) {
      db.prepare(`
        UPDATE keywords
        SET
          short_name = ?,
          keyword = ?,
          favicon_url = ?,
          url = ?,
          suggest_url = ?,
          new_tab_url = ?,
          image_url = ?,
          safe_for_autoreplace = 0,
          prepopulate_id = ?,
          created_by_policy = 1,
          enforced_by_policy = 1,
          is_active = 1,
          last_modified = ?,
          sync_guid = CASE
            WHEN sync_guid IS NULL OR sync_guid = '' THEN ?
            ELSE sync_guid
          END,
          url_hash = NULL
        WHERE id = ?
      `).run(
        engine.shortName,
        engine.keyword,
        engine.faviconUrl,
        engine.url,
        engine.suggestUrl,
        engine.newTabUrl,
        engine.imageUrl,
        NO_SEARCH_MARKERS.prepopulateId,
        now,
        syncGuid,
        existing.id,
      )
      result = 'patched'
    }
    else {
      db.prepare(`
        INSERT INTO keywords (
          short_name, keyword, favicon_url, url, safe_for_autoreplace,
          originating_url, date_created, usage_count, input_encodings, suggest_url,
          prepopulate_id, created_by_policy, last_modified, sync_guid, alternate_urls,
          image_url, search_url_post_params, suggest_url_post_params, image_url_post_params,
          new_tab_url, last_visited, created_from_play_api, is_active, starter_pack_id,
          enforced_by_policy, featured_by_policy, url_hash
        ) VALUES (
          ?, ?, ?, ?, 0,
          '', ?, 0, 'UTF-8', ?,
          ?, 1, ?, ?, '',
          ?, '', '', '',
          ?, 0, 0, 1, 0,
          1, 0, NULL
        )
      `).run(
        engine.shortName,
        engine.keyword,
        engine.faviconUrl,
        engine.url,
        now,
        engine.suggestUrl,
        NO_SEARCH_MARKERS.prepopulateId,
        now,
        syncGuid,
        engine.imageUrl,
        engine.newTabUrl,
      )
      result = 'patched'
    }

    // 删掉其它 No Search / 占位 URL 残留（保留我们占着的 prepopulate_id=1 行）
    db.prepare(`
      DELETE FROM keywords
      WHERE id != (
        SELECT id FROM keywords WHERE keyword = ? LIMIT 1
      )
      AND (
        url = ?
        OR keyword = ?
        OR short_name = ?
      )
    `).run(
      engine.keyword,
      NO_SEARCH_MARKERS.url,
      NO_SEARCH_MARKERS.keyword,
      NO_SEARCH_MARKERS.shortName,
    )

    const verify = db.prepare(`
      SELECT url, prepopulate_id, keyword FROM keywords
      WHERE prepopulate_id = ? OR keyword = ?
      ORDER BY CASE WHEN prepopulate_id = 1 THEN 0 ELSE 1 END
      LIMIT 1
    `).get(NO_SEARCH_MARKERS.prepopulateId, engine.keyword) as {
      url: string
      prepopulate_id: number
      keyword: string
    } | undefined

    if (!verify || isNoSearchUrl(verify.url) || verify.keyword !== engine.keyword) {
      throw new Error(
        `[SessionBoot] web data search verify failed keyword=${verify?.keyword ?? '(missing)'} url=${verify?.url ?? '(missing)'} prepopulate_id=${verify?.prepopulate_id ?? '(missing)'}`,
      )
    }

    return result
  }
  finally {
    db.close()
  }
}

/** Preferences 侧是否已是目标托管引擎（keyword + url 都要对）。 */
export function prefsHasManagedSearch(
  prefs: Record<string, unknown>,
  region: SearchRegion,
): boolean {
  const data = prefs.default_search_provider_data
  if (!data || typeof data !== 'object')
    return false
  const template = (data as Record<string, unknown>).template_url_data
  if (!template || typeof template !== 'object')
    return false
  const t = template as Record<string, unknown>
  const engine = managedSearchEngineForRegion(region)
  return t.keyword === engine.keyword
    && t.url === engine.url
    && !isNoSearchUrl(typeof t.url === 'string' ? t.url : null)
}
