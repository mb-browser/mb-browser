import { describe, expect, it } from 'vitest'
import { createSyncRouteHarness } from '../test/sync-route-harness.js'
import { isValidStorageEndpoint, isValidStoragePrefix } from '../lib/storage-targets.js'
import { storageTargetsRouter } from './storage-targets.js'

function setup() {
  const h = createSyncRouteHarness(app => app.route('/api/storage-targets', storageTargetsRouter), {
    users: [{ id: 'admin1', role: 'admin' }],
  })
  ;(h.env as unknown as Record<string, string>).CONFIG_ENCRYPTION_KEY = 'test-key'
  const call = (method: string, path: string, body?: unknown) =>
    h.request(`/api/storage-targets${path}`, { method, user: 'admin1', body: body === undefined ? undefined : JSON.stringify(body) })
  const base = { name: 'target', bucket: 'bucket' }
  const direct = { ...base, uploadMode: 'direct', endpoint: 'https://abc.r2.cloudflarestorage.com', accessKeyId: 'AK', secretAccessKey: 'SK' }
  return { ...h, call, base, direct }
}

const count = (d1: ReturnType<typeof setup>['d1']) => (d1.raw.prepare('SELECT COUNT(*) AS n FROM storage_targets').get() as { n: number }).n

describe('prefix is restricted to [A-Za-z0-9._/-]', () => {
  it.each(['browsers/', 'team-1/browsers.v2/', 'a_b', 'A/B/C'])('isValidStoragePrefix accepts %j', (prefix) => {
    expect(isValidStoragePrefix(prefix)).toBe(true)
  })

  it.each(['', 'a@b/', 'a+b/', 'a:b/', 'a=b/', 'a&b/', 'a$b/', 'a,b/', 'a;b/', 'a b/', '中文/', '../x/', 'a/../b/', 'a/./b', 'a//b/', '/abs/', 'a?b', 'a#b', 'a\\b', 'a%2Fb', 42, null])('isValidStoragePrefix rejects %j', (prefix) => {
    expect(isValidStoragePrefix(prefix)).toBe(false)
  })

  it('POST rejects an invalid prefix with 400 storage_prefix_invalid and stores nothing', async () => {
    const { call, base, d1 } = setup()
    const before = count(d1)
    const res = await call('POST', '', { ...base, prefix: 'team@a/' })
    expect(res.status).toBe(400)
    expect((await res.json() as { code: string }).code).toBe('storage_prefix_invalid')
    expect(count(d1)).toBe(before)
  })

  it('POST accepts a valid prefix and defaults to browsers/ + proxy when omitted', async () => {
    const { call, base } = setup()
    const a = await call('POST', '', { ...base, prefix: 'team-1/browsers.v2/' })
    expect(a.status).toBe(201)
    expect((await a.json() as { prefix: string }).prefix).toBe('team-1/browsers.v2/')
    const b = await call('POST', '', base)
    expect(b.status).toBe(201)
    expect(await b.json()).toMatchObject({ prefix: 'browsers/', uploadMode: 'proxy', region: 'auto', endpoint: null, hasCredentials: false })
  })

  it('PUT rejects changing to an invalid prefix; the stored value is unchanged', async () => {
    const { call, base, d1 } = setup()
    const { id } = await (await call('POST', '', base)).json() as { id: string }
    const res = await call('PUT', `/${id}`, { prefix: 'a;b/' })
    expect(res.status).toBe(400)
    expect((await res.json() as { code: string }).code).toBe('storage_prefix_invalid')
    expect((d1.raw.prepare('SELECT prefix FROM storage_targets WHERE id = ?').get(id) as { prefix: string }).prefix).toBe('browsers/')
    expect((await call('PUT', `/${id}`, { prefix: 'ok/' })).status).toBe(200)
  })

  it('PUT that resubmits an unchanged legacy prefix (the form always sends it) can still edit other fields', async () => {
    const { call, base, d1 } = setup()
    const { id } = await (await call('POST', '', base)).json() as { id: string }
    d1.raw.prepare('UPDATE storage_targets SET prefix = ? WHERE id = ?').run('legacy@x/', id)
    const res = await call('PUT', `/${id}`, { name: 'renamed', prefix: 'legacy@x/' })
    expect(res.status).toBe(200)
    expect((await res.json() as { name: string }).name).toBe('renamed')
  })
})

describe('endpoint and upload mode', () => {
  it.each(['https://abc.r2.cloudflarestorage.com', 'http://minio.lan:9000', 'https://s3.example.test/base/'])('accepts endpoint %j', (endpoint) => {
    expect(isValidStorageEndpoint(endpoint)).toBe(true)
  })

  it.each(['', 'ftp://x', 'https://u:p@x', 'https://x?a=1', 'https://x#f', 'not a url', 42])('rejects endpoint %j', (endpoint) => {
    expect(isValidStorageEndpoint(endpoint)).toBe(false)
  })

  it('direct mode requires endpoint and both keys; the keys are never returned', async () => {
    const { call, base, direct } = setup()
    const missing = await call('POST', '', { ...base, uploadMode: 'direct', endpoint: 'https://x.test' })
    expect(missing.status).toBe(400)
    expect((await missing.json() as { code: string }).code).toBe('storage_direct_incomplete')

    const ok = await call('POST', '', direct)
    expect(ok.status).toBe(201)
    const body = await ok.json() as Record<string, unknown>
    expect(body).toMatchObject({ uploadMode: 'direct', hasCredentials: true })
    expect(JSON.stringify(body)).not.toContain('SK')
  })

  it('switching an existing target to direct uses the stored keys; clearing the endpoint is rejected', async () => {
    const { call, direct } = setup()
    const { id } = await (await call('POST', '', { ...direct, uploadMode: 'proxy' })).json() as { id: string }
    expect((await call('PUT', `/${id}`, { uploadMode: 'direct' })).status).toBe(200)
    const cleared = await call('PUT', `/${id}`, { endpoint: null })
    expect(cleared.status).toBe(400)
    expect((await cleared.json() as { code: string }).code).toBe('storage_direct_incomplete')
  })

  it('a server with local-directory storage refuses direct upload (clients could not reach that storage)', async () => {
    const { call, base, direct, env } = setup()
    ;(env as unknown as { STORAGE_LOCAL: true }).STORAGE_LOCAL = true
    const created = await call('POST', '', direct)
    expect(created.status).toBe(400)
    expect((await created.json() as { code: string }).code).toBe('storage_direct_unsupported')
    const { id } = await (await call('POST', '', base)).json() as { id: string }
    const switched = await call('PUT', `/${id}`, { uploadMode: 'direct', endpoint: direct.endpoint, accessKeyId: 'AK', secretAccessKey: 'SK' })
    expect((await switched.json() as { code: string }).code).toBe('storage_direct_unsupported')
  })

  it('rejects a malformed endpoint and an unknown upload mode', async () => {
    const { call, base } = setup()
    const badEndpoint = await call('POST', '', { ...base, endpoint: 'https://x?y=1' })
    expect((await badEndpoint.json() as { code: string }).code).toBe('storage_endpoint_invalid')
    expect((await call('POST', '', { ...base, uploadMode: 'presigned' })).status).toBe(400)
  })

  it('a proxy target may drop its endpoint', async () => {
    const { call, direct } = setup()
    const { id } = await (await call('POST', '', { ...direct, uploadMode: 'proxy' })).json() as { id: string }
    const res = await call('PUT', `/${id}`, { endpoint: null })
    expect(res.status).toBe(200)
    expect((await res.json() as { endpoint: string | null }).endpoint).toBeNull()
  })
})
