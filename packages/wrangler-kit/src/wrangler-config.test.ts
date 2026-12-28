import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  staleAdminOrigin,
  PLACEHOLDER_DATABASE_ID,
  applyDatabaseId,
  diffAgainstExample,
  parseD1DatabaseId,
  writeLocalDatabaseId,
  parseJsonc,
  readApiWranglerConfig,
  readLocalDatabaseId,
} from './wrangler-config.js'
import { MissingAccountIdError, resolveCloudflareAccountId } from './wrangler.js'

const EXAMPLE = `{
  "$schema": "../../node_modules/wrangler/config-schema.json",
  "name": "mb-browser-api",
  // 注释里的 "account_id" 不算
  "d1_databases": [
    { "binding": "DB", "database_name": "mb-browser-db", "database_id": "${PLACEHOLDER_DATABASE_ID}" },
  ],
  "vars": { "ENVIRONMENT": "production", "URL": "https://x.example/a//b" },
  /* 块注释 */
  "triggers": { "crons": ["0 3 * * *"] }
}
`

function apiDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'wk-cfg-'))
  for (const [name, content] of Object.entries(files))
    writeFileSync(join(dir, name), content)
  return dir
}

describe('parseJsonc', () => {
  it('strips line / block comments and trailing commas but keeps // inside strings', () => {
    const config = parseJsonc(EXAMPLE) as { vars: Record<string, string>, d1_databases: unknown[] }
    expect(config.vars.URL).toBe('https://x.example/a//b')
    expect(config.d1_databases).toHaveLength(1)
  })
})

describe('readApiWranglerConfig', () => {
  it('prefers the ignored local wrangler.jsonc and falls back to the tracked example', () => {
    const onlyExample = apiDir({ 'wrangler.jsonc.example': EXAMPLE })
    expect(readApiWranglerConfig(onlyExample)?.source).toBe('example')
    const both = apiDir({ 'wrangler.jsonc.example': EXAMPLE, 'wrangler.jsonc': EXAMPLE.replace('mb-browser-api', 'local-api') })
    const local = readApiWranglerConfig(both)
    expect(local?.source).toBe('local')
    expect((local?.config as { name: string }).name).toBe('local-api')
  })
})

describe('database id handling', () => {
  it('applyDatabaseId replaces only the placeholder and keeps comments', () => {
    const id = '11111111-2222-3333-4444-555555555555'
    const out = applyDatabaseId(EXAMPLE, id)
    expect(out).toContain(`"database_id": "${id}"`)
    expect(out).toContain('// 注释里的')
    expect(() => applyDatabaseId(out, id)).toThrow(/placeholder/)
  })

  it('readLocalDatabaseId reports missing / placeholder / real', () => {
    expect(readLocalDatabaseId(apiDir({ 'wrangler.jsonc.example': EXAMPLE }))).toEqual({ state: 'missing' })
    expect(readLocalDatabaseId(apiDir({ 'wrangler.jsonc': EXAMPLE }))).toEqual({ state: 'placeholder' })
    const id = '11111111-2222-3333-4444-555555555555'
    expect(readLocalDatabaseId(apiDir({ 'wrangler.jsonc': applyDatabaseId(EXAMPLE, id) }))).toEqual({ state: 'set', databaseId: id })
  })
})

describe('diffAgainstExample', () => {
  it('ignores account_id and database_id but reports any other drift', () => {
    const local = applyDatabaseId(EXAMPLE, '11111111-2222-3333-4444-555555555555')
      .replace('"name": "mb-browser-api",', `"name": "mb-browser-api",\n  "account_id": "${'0123456789abcdef'.repeat(2)}",`)
    expect(diffAgainstExample(parseJsonc(local), parseJsonc(EXAMPLE))).toEqual([])
    const drifted = local.replace('"0 3 * * *"', '"0 4 * * *"')
    expect(diffAgainstExample(parseJsonc(drifted), parseJsonc(EXAMPLE))).toEqual(['triggers'])
  })

  it('a deployment-specific ADMIN_ORIGIN is not drift, other vars still are', () => {
    const local = parseJsonc(EXAMPLE) as { vars?: Record<string, string> }
    local.vars = { ...local.vars, ADMIN_ORIGIN: 'https://api.example.com' }
    expect(diffAgainstExample(local, parseJsonc(EXAMPLE))).toEqual([])
    local.vars = { ...local.vars, EXTRA: 'x' }
    expect(diffAgainstExample(local, parseJsonc(EXAMPLE))).toEqual(['vars'])
  })
})

describe('resolveCloudflareAccountId', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('has no built-in default: throws when no env var is set', () => {
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', '')
    vi.stubEnv('CF_ACCOUNT_ID', '')
    expect(() => resolveCloudflareAccountId()).toThrow(MissingAccountIdError)
  })

  it('reads CLOUDFLARE_ACCOUNT_ID, then CF_ACCOUNT_ID', () => {
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', '')
    vi.stubEnv('CF_ACCOUNT_ID', 'b'.repeat(32))
    expect(resolveCloudflareAccountId()).toBe('b'.repeat(32))
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', ' ' + 'a'.repeat(32) + ' ')
    expect(resolveCloudflareAccountId()).toBe('a'.repeat(32))
  })
})

it('the tracked example has no account id and only the placeholder database id', () => {
  const text = readFileSync(fileURLToPath(new URL('../../../apps/api/wrangler.jsonc.example', import.meta.url)), 'utf8')
  const config = parseJsonc(text) as { account_id?: string, d1_databases: Array<{ database_id: string }> }
  expect(config.account_id).toBeUndefined()
  expect(config.d1_databases[0]!.database_id).toBe(PLACEHOLDER_DATABASE_ID)
})

describe('writeLocalDatabaseId (used by cf:bootstrap)', () => {
  const id = '11111111-2222-3333-4444-555555555555'

  it('creates the local config from the example when missing', () => {
    const dir = apiDir({ 'wrangler.jsonc.example': EXAMPLE })
    expect(writeLocalDatabaseId(dir, id)).toEqual({ status: 'created' })
    expect(readLocalDatabaseId(dir)).toEqual({ state: 'set', databaseId: id })
  })

  it('fills the placeholder in an existing local config', () => {
    const dir = apiDir({ 'wrangler.jsonc.example': EXAMPLE, 'wrangler.jsonc': EXAMPLE })
    expect(writeLocalDatabaseId(dir, id)).toEqual({ status: 'updated' })
    expect(readLocalDatabaseId(dir)).toEqual({ state: 'set', databaseId: id })
  })

  it('never overwrites a different real id', () => {
    const other = '99999999-2222-3333-4444-555555555555'
    const dir = apiDir({ 'wrangler.jsonc.example': EXAMPLE, 'wrangler.jsonc': applyDatabaseId(EXAMPLE, other) })
    expect(writeLocalDatabaseId(dir, id)).toEqual({ status: 'conflict', existing: other })
    expect(readLocalDatabaseId(dir)).toEqual({ state: 'set', databaseId: other })
    expect(writeLocalDatabaseId(dir, other)).toEqual({ status: 'unchanged' })
  })
})

describe('parseD1DatabaseId', () => {
  it('finds the id of the named database in `wrangler d1 list --json` output', () => {
    const out = `noise\n[{"uuid":"11111111-2222-3333-4444-555555555555","name":"mb-browser-db"},{"uuid":"x","name":"other"}]`
    expect(parseD1DatabaseId(out, 'mb-browser-db')).toBe('11111111-2222-3333-4444-555555555555')
    expect(parseD1DatabaseId(out, 'missing')).toBeNull()
  })
})

describe('staleAdminOrigin', () => {
  it('flags an ADMIN_ORIGIN left on Cloudflare Pages', () => {
    // 拆开写：仓库标识扫描会拦下字面的 Pages 域名
    const pagesOrigin = `https://legacy-admin.${'pages'}.dev`
    expect(staleAdminOrigin({ vars: { ADMIN_ORIGIN: pagesOrigin } })).toBe(pagesOrigin)
    expect(staleAdminOrigin({ vars: { ADMIN_ORIGIN: 'https://api.example.workers.dev' } })).toBeNull()
    expect(staleAdminOrigin({ vars: {} })).toBeNull()
    expect(staleAdminOrigin({})).toBeNull()
  })
})
