import { describe, expect, it } from 'vitest'
import { createSyncRouteHarness } from '../test/sync-route-harness.js'
import { isFixedStoragePrefix, isValidStorageEndpoint } from '../lib/storage-targets.js'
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

describe('prefix is fixed to browsers/', () => {
  it.each(['browsers/', 'browsers'])('isFixedStoragePrefix accepts %j', (prefix) => {
    expect(isFixedStoragePrefix(prefix)).toBe(true)
  })

  it.each(['', 'team-1/browsers/', 'browsers//', 'Browsers/', 'a/browsers/', 42, null])('isFixedStoragePrefix rejects %j', (prefix) => {
    expect(isFixedStoragePrefix(prefix)).toBe(false)
  })

  it('POST rejects any other prefix with 400 storage_prefix_fixed and stores nothing', async () => {
    const { call, base, d1 } = setup()
    const before = count(d1)
    const res = await call('POST', '', { ...base, prefix: 'team-1/' })
    expect(res.status).toBe(400)
    expect((await res.json() as { code: string }).code).toBe('storage_prefix_fixed')
    expect(count(d1)).toBe(before)
  })

  it('POST stores browsers/ whether the prefix is omitted or given without the trailing slash', async () => {
    const { call, base } = setup()
    const a = await call('POST', '', { ...base, prefix: 'browsers' })
    expect(a.status).toBe(201)
    expect((await a.json() as { prefix: string }).prefix).toBe('browsers/')
    const b = await call('POST', '', base)
    expect(b.status).toBe(201)
    expect(await b.json()).toMatchObject({ prefix: 'browsers/', uploadMode: 'proxy', region: 'auto', endpoint: null, hasCredentials: false })
  })

  it('PUT rejects another prefix; the stored value is unchanged', async () => {
    const { call, base, d1 } = setup()
    const { id } = await (await call('POST', '', base)).json() as { id: string }
    const res = await call('PUT', `/${id}`, { prefix: 'other/' })
    expect(res.status).toBe(400)
    expect((await res.json() as { code: string }).code).toBe('storage_prefix_fixed')
    expect((d1.raw.prepare('SELECT prefix FROM storage_targets WHERE id = ?').get(id) as { prefix: string }).prefix).toBe('browsers/')
  })

  it('a legacy row with another prefix is reported as browsers/ and reset on the next save', async () => {
    const { call, base, d1 } = setup()
    const { id } = await (await call('POST', '', base)).json() as { id: string }
    d1.raw.prepare('UPDATE storage_targets SET prefix = ? WHERE id = ?').run('legacy/', id)
    expect((await (await call('GET', `/${id}`)).json() as { prefix: string }).prefix).toBe('browsers/')
    const res = await call('PUT', `/${id}`, { name: 'renamed', prefix: 'browsers/' })
    expect(res.status).toBe(200)
    expect((await res.json() as { name: string }).name).toBe('renamed')
    expect((d1.raw.prepare('SELECT prefix FROM storage_targets WHERE id = ?').get(id) as { prefix: string }).prefix).toBe('browsers/')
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
