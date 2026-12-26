import { mkdir, mkdtemp, writeFile, readFile, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  buildDefaultSearchPolicies,
  clearChromiumSecurePreferences,
  clearLocalTestSearchPolicies,
  ensureWebDataDefaultSearch,
  untrackSecureSearchPreferences,
  writeLocalTestSearchPolicies,
} from './chromium-search.js'

function seedWebData(path: string, url = 'http://{searchTerms}'): void {
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE keywords (
      id INTEGER PRIMARY KEY,
      short_name VARCHAR NOT NULL,
      keyword VARCHAR NOT NULL,
      favicon_url VARCHAR NOT NULL,
      url VARCHAR NOT NULL,
      safe_for_autoreplace INTEGER,
      originating_url VARCHAR,
      date_created INTEGER DEFAULT 0,
      usage_count INTEGER DEFAULT 0,
      input_encodings VARCHAR,
      suggest_url VARCHAR,
      prepopulate_id INTEGER DEFAULT 0,
      created_by_policy INTEGER DEFAULT 0,
      last_modified INTEGER DEFAULT 0,
      sync_guid VARCHAR,
      alternate_urls VARCHAR,
      image_url VARCHAR,
      search_url_post_params VARCHAR,
      suggest_url_post_params VARCHAR,
      image_url_post_params VARCHAR,
      new_tab_url VARCHAR,
      last_visited INTEGER DEFAULT 0,
      created_from_play_api INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 0,
      starter_pack_id INTEGER DEFAULT 0,
      enforced_by_policy INTEGER DEFAULT 0,
      featured_by_policy INTEGER DEFAULT 0,
      url_hash BLOB
    );
  `)
  db.prepare(`
    INSERT INTO keywords (
      short_name, keyword, favicon_url, url, safe_for_autoreplace,
      prepopulate_id, suggest_url, new_tab_url, image_url, url_hash
    ) VALUES ('No Search', 'nosearch', '', ?, 1, 1, '', '', '', X'DEADBEEF')
  `).run(url)
  db.close()
}

describe('chromium-search', () => {
  it('clears Secure Preferences file (legacy helper)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-secure-prefs-'))
    const defaultDir = join(dir, 'Default')
    await mkdir(defaultDir, { recursive: true })
    await writeFile(join(defaultDir, 'Secure Preferences'), '{"protection":{}}', 'utf8')
    await writeFile(join(defaultDir, 'Secure Preferences.bak'), '{}', 'utf8')

    await clearChromiumSecurePreferences(defaultDir)
    await expect(access(join(defaultDir, 'Secure Preferences'))).rejects.toThrow()
  })

  it('untracks search-related secure macs without deleting the file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-untrack-secure-'))
    const defaultDir = join(dir, 'Default')
    await mkdir(defaultDir, { recursive: true })
    await writeFile(join(defaultDir, 'Secure Preferences'), JSON.stringify({
      protection: {
        macs: {
          default_search_provider_data: { template_url_data: 'AAA' },
          session: { restore_on_startup: 'BBB' },
          extensions: { settings: 'CCC' },
        },
        super_mac: 'SUPER',
      },
      extensions: { settings: { keep: true } },
    }), 'utf8')

    expect(await untrackSecureSearchPreferences(defaultDir)).toBe('updated')
    const secure = JSON.parse(await readFile(join(defaultDir, 'Secure Preferences'), 'utf8')) as {
      protection: { macs: Record<string, unknown>, super_mac?: string }
      extensions: { settings: { keep: boolean } }
    }
    expect(secure.protection.macs.default_search_provider_data).toBeUndefined()
    expect(secure.protection.macs.session).toBeUndefined()
    expect(secure.protection.macs.extensions).toEqual({ settings: 'CCC' })
    expect(secure.protection.super_mac).toBeUndefined()
    expect(secure.extensions.settings.keep).toBe(true)
  })

  it('writes and clears local test search policies in Local State', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-local-policy-'))
    await writeLocalTestSearchPolicies(dir, 'global')
    const state = JSON.parse(await readFile(join(dir, 'Local State'), 'utf8')) as {
      local_test_policies_for_next_startup: string
    }
    const policies = JSON.parse(state.local_test_policies_for_next_startup) as Record<string, unknown>
    expect(policies).toMatchObject(buildDefaultSearchPolicies('global'))
    expect(await clearLocalTestSearchPolicies(dir)).toBe('cleared')
    const cleared = JSON.parse(await readFile(join(dir, 'Local State'), 'utf8')) as Record<string, unknown>
    expect(cleared.local_test_policies_for_next_startup).toBeUndefined()
  })

  it('replaces No Search url but keeps prepopulate_id=1', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-webdata-search-'))
    const defaultDir = join(dir, 'Default')
    await mkdir(defaultDir, { recursive: true })
    const webData = join(defaultDir, 'Web Data')
    seedWebData(webData)

    expect(await ensureWebDataDefaultSearch(defaultDir, 'global')).toBe('patched')

    const db = new DatabaseSync(webData)
    const row = db.prepare(
      `SELECT short_name, keyword, url, prepopulate_id, url_hash FROM keywords WHERE prepopulate_id = 1`,
    ).get() as {
      short_name: string
      keyword: string
      url: string
      prepopulate_id: number
      url_hash: unknown
    }
    const nosearch = db.prepare(
      `SELECT COUNT(*) AS n FROM keywords WHERE keyword = 'nosearch' OR url = 'http://{searchTerms}'`,
    ).get() as { n: number }
    db.close()

    expect(row.short_name).toBe('Google')
    expect(row.keyword).toBe('mb-google')
    expect(row.url).toContain('google.com/search')
    expect(row.prepopulate_id).toBe(1)
    expect(row.url_hash).toBeNull()
    expect(Number(nosearch.n)).toBe(0)

    expect(await ensureWebDataDefaultSearch(defaultDir, 'global')).toBe('unchanged')
  })

  it('returns missing when Web Data absent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-webdata-missing-'))
    const defaultDir = join(dir, 'Default')
    await mkdir(defaultDir, { recursive: true })
    expect(await ensureWebDataDefaultSearch(defaultDir, 'cn')).toBe('missing')
  })
})
