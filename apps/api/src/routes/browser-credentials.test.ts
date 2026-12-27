import { Hono } from 'hono'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../lib/browser-access.js', () => ({
  requireBrowserAccess: vi.fn(async () => ({ ok: true })),
}))
vi.mock('../lib/storage-targets.js', () => ({
  resolveStorageTargetForBrowser: vi.fn(async () => ({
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
    created_at: '',
    updated_at: '',
  })),
}))

const { browserCredentialsRouter } = await import('./browser-credentials.js')

const BROWSER_ID = '11111111-1111-4111-8111-111111111111'

function createApp() {
  const app = new Hono<{ Bindings: Env }>()
  app.route('/api/browsers', browserCredentialsRouter)
  // bundle 上传凭证要求持锁；假 DB 对 sync_locks 查询返回由 inst-1 持有的未过期锁
  const lockRow = { holder_instance_id: 'inst-1', expires_at: new Date(Date.now() + 600_000).toISOString() }
  const env = {
    DB: {
      prepare: (sql: string) => ({
        // all()：隐式获取语句；他人持有未过期锁时不返回行
        bind: () => ({
          first: async () => (/sync_locks/.test(sql) ? lockRow : { id: BROWSER_ID }),
          all: async () => ({ results: [] }),
        }),
      }),
    },
    CONFIG_ENCRYPTION_KEY: '',
  } as unknown as Env
  return { app, env }
}

async function post(path: string, body: unknown, instanceId = 'inst-1') {
  const { app, env } = createApp()
  return app.request(`/api/browsers/${BROWSER_ID}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Instance-Id': instanceId },
    body: JSON.stringify(body),
  }, env)
}

describe('browser credentials routes: object name whitelist', () => {
  beforeEach(() => vi.clearAllMocks())

  it('download-credentials: accepts the legal names', async () => {
    const res = await post('download-credentials', { objects: ['bundle.tar.gz', 'manifest.json'] })
    expect(res.status).toBe(200)
    const json = await res.json() as { objects: Record<string, { key: string }> }
    expect(json.objects['bundle.tar.gz']!.key).toBe(`browsers/${BROWSER_ID}/bundle.tar.gz`)
  })

  it('upload-credentials: accepts storage-state / manifest but never the official bundle', async () => {
    const ok = await post('upload-credentials', { objects: ['storage-state.json', 'manifest.json'] })
    expect(ok.status).toBe(200)
    const json = await ok.json() as { objects: Record<string, { key: string }> }
    expect(json.objects['storage-state.json']!.key).toBe(`browsers/${BROWSER_ID}/storage-state.json`)
    for (const objects of [['bundle.tar.gz'], ['bundle.tar.gz', 'manifest.json']]) {
      const res = await post('upload-credentials', { objects })
      expect(res.status).toBe(400)
      expect((await res.json() as { code: string }).code).toBe('invalid_body')
    }
  })

  for (const path of ['upload-credentials', 'download-credentials']) {

    for (const objects of [
      ['../x/bundle.tar.gz'],
      ['../../?list-type=2'],
      ['bundle.tar.gz?x=1'],
      [''],
      [1],
      'bundle.tar.gz',
      [],
      ['bundle.tar.gz', 'bundle.tar.gz', 'manifest.json', 'storage-state.json'],
    ]) {
      it(`${path}: rejects ${JSON.stringify(objects)} with 400 invalid_body`, async () => {
        const res = await post(path, { objects })
        expect(res.status).toBe(400)
        const json = await res.json() as { code?: string }
        expect(json.code).toBe('invalid_body')
      })
    }
  }
})

describe('upload-credentials: bundle staging and lock', () => {
  const STAGING = 'bundle-staging/22222222-2222-4222-8222-222222222222.tar.gz'
  const STATE_STAGING = 'storage-state-staging/22222222-2222-4222-8222-222222222222.json'

  it('presigns a staging object for the lock holder', async () => {
    const res = await post('upload-credentials', { objects: [STAGING] })
    expect(res.status).toBe(200)
    const json = await res.json() as { objects: Record<string, { key: string, contentType?: string }> }
    expect(json.objects[STAGING]!.key).toBe(`browsers/${BROWSER_ID}/${STAGING}`)
    expect(json.objects[STAGING]!.contentType).toBe('application/gzip')
  })

  it('refuses staging credentials (bundle and storage-state) to a non-holder with 409 lock_not_held', async () => {
    for (const objects of [[STAGING], [STATE_STAGING]]) {
      const res = await post('upload-credentials', { objects }, 'someone-else')
      expect(res.status).toBe(409)
      expect((await res.json() as { code: string }).code).toBe('lock_not_held')
    }
    // 正式 storage-state 的直传凭证也只签给持锁者，且不隐式获取
    const direct = await post('upload-credentials', { objects: ['storage-state.json'] }, 'someone-else')
    expect(direct.status).toBe(409)
    expect((await direct.json() as { code: string }).code).toBe('lock_not_held')
    expect((await post('upload-credentials', { objects: ['storage-state.json'] })).status).toBe(200)
  })

  it('the lock holder gets a JSON-typed URL for the storage-state staging object', async () => {
    const res = await post('upload-credentials', { objects: [STAGING, STATE_STAGING] })
    expect(res.status).toBe(200)
    const json = await res.json() as { objects: Record<string, { key: string, contentType?: string }> }
    expect(json.objects[STATE_STAGING]!.key).toBe(`browsers/${BROWSER_ID}/${STATE_STAGING}`)
    expect(json.objects[STATE_STAGING]!.contentType).toBe('application/json')
    expect((await post('download-credentials', { objects: [STATE_STAGING] })).status).toBe(400)
    expect((await post('upload-credentials', { objects: ['storage-state-staging/x.json'] })).status).toBe(400)
  })

  it('staging names are upload-only and must carry a UUID', async () => {
    expect((await post('download-credentials', { objects: [STAGING] })).status).toBe(400)
    for (const bad of ['bundle-staging/x.tar.gz', 'bundle-staging/../bundle.tar.gz', `${STAGING}?a=1`])
      expect((await post('upload-credentials', { objects: [bad] })).status).toBe(400)
  })
})
