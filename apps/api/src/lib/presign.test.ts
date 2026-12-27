import { describe, expect, it } from 'vitest'
import type { BrowserDataObjectName } from '@mb-browser/shared'
import type { StorageTargetRow } from './storage-targets.js'
import { presignObjects } from './presign.js'

const BROWSER_ID = '11111111-1111-4111-8111-111111111111'

function account(overrides: Partial<StorageTargetRow> = {}): StorageTargetRow {
  return {
    id: 'acc-1',
    name: 'test',
    endpoint: 'https://abc123.r2.cloudflarestorage.com',
    region: 'auto',
    bucket: 'mb-bucket',
    prefix: 'browsers/',
    access_key_id: 'AKID',
    secret_access_key: 'SECRET',
    is_default: 1,
    upload_mode: 'direct',
    status: 'active',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

const MALICIOUS: unknown[] = [
  '../x/bundle.tar.gz',
  '../../?list-type=2',
  'bundle.tar.gz?x=1',
  'bundle.tar.gz#frag',
  '',
  42,
  null,
]

describe('presignObjects', () => {
  it('signs the three legal names under browsers/{id}/', async () => {
    for (const method of ['GET', 'PUT'] as const) {
      // 正式 bundle 只签下载，不签上传
      const names: BrowserDataObjectName[] = method === 'GET'
        ? ['storage-state.json', 'bundle.tar.gz', 'manifest.json']
        : ['storage-state.json', 'manifest.json']
      const signed = await presignObjects(account(), BROWSER_ID, names, method)
      expect(Object.keys(signed).sort()).toEqual([...names].sort())
      for (const name of names) {
        const entry = signed[name]!
        expect(entry.key).toBe(`browsers/${BROWSER_ID}/${name}`)
        const url = new URL(entry.url)
        expect(url.pathname).toBe(`/mb-bucket/browsers/${BROWSER_ID}/${name}`)
        expect(url.searchParams.get('list-type')).toBeNull()
      }
    }
  })

  it('refuses to sign an upload of the official bundle', async () => {
    await expect(presignObjects(account(), BROWSER_ID, ['bundle.tar.gz'], 'PUT')).rejects.toThrow(/Invalid object name/)
  })

  for (const bad of MALICIOUS) {
    it(`rejects malicious object name ${JSON.stringify(bad)}`, async () => {
      await expect(
        presignObjects(account(), BROWSER_ID, [bad as BrowserDataObjectName], 'GET'),
      ).rejects.toThrow()
    })
  }

  for (const badId of ['../other', 'a/b', 'x?list-type=2', 'x#y', '..', '']) {
    it(`rejects unsafe browserId ${JSON.stringify(badId)}`, async () => {
      await expect(
        presignObjects(account(), badId, ['bundle.tar.gz'], 'GET'),
      ).rejects.toThrow()
    })
  }
})

describe('storage target prefix characters', () => {
  // 旧数据里可能已有这些前缀：URL.pathname 不编码它们，而 encodeURIComponent 会，原先逐段比较必然 500
  it.each(['team@a/', 'a+b/', 'a:b/', 'a=b/', 'a&b/', 'a$b/', 'a,b/', 'a;b/', 'deep/er.v2/pre-fix_1'])('signs under legacy prefix %j', async (prefix) => {
    const signed = await presignObjects(account({ prefix }), BROWSER_ID, ['bundle.tar.gz'], 'GET')
    const normalized = prefix.endsWith('/') ? prefix : `${prefix}/`
    expect(signed['bundle.tar.gz']!.key).toBe(`${normalized}${BROWSER_ID}/bundle.tar.gz`)
    expect(new URL(signed['bundle.tar.gz']!.url).pathname).toBe(`/mb-bucket/${normalized}${BROWSER_ID}/bundle.tar.gz`)
  })

  it.each(['../x/', 'a/../b/', 'a/./b/', 'a?b/', 'a#b/', 'a\\b/', 'a/%2e%2e/b/'])('still refuses prefix %j that the URL parser would rewrite', async (prefix) => {
    await expect(presignObjects(account({ prefix }), BROWSER_ID, ['bundle.tar.gz'], 'GET')).rejects.toThrow()
  })

  it.each(['../other', 'b?x', 'b#x'])('still refuses bucket %j', async (bucket) => {
    await expect(presignObjects(account({ bucket }), BROWSER_ID, ['bundle.tar.gz'], 'GET')).rejects.toThrow()
  })

  it('keeps a path-style endpoint base', async () => {
    const signed = await presignObjects(account({ endpoint: 'https://s3.example.test/base/' }), BROWSER_ID, ['manifest.json'], 'GET')
    expect(new URL(signed['manifest.json']!.url).pathname).toBe(`/base/mb-bucket/browsers/${BROWSER_ID}/manifest.json`)
  })
})

describe('direct upload prerequisites', () => {
  it('refuses to sign without an endpoint or credentials', async () => {
    await expect(presignObjects(account({ endpoint: null }), BROWSER_ID, ['manifest.json'], 'GET')).rejects.toThrow(/endpoint/)
    await expect(presignObjects(account({ secret_access_key: '' }), BROWSER_ID, ['manifest.json'], 'GET')).rejects.toThrow(/credentials/)
  })

  it('signs with the configured region', async () => {
    const signed = await presignObjects(account({ endpoint: 'https://s3.eu-central-1.amazonaws.com', region: 'eu-central-1' }), BROWSER_ID, ['manifest.json'], 'GET')
    expect(new URL(signed['manifest.json']!.url).searchParams.get('X-Amz-Credential')).toContain('/eu-central-1/s3/')
  })
})
