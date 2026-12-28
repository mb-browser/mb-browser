import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createAdminStatic, type AdminStaticHandler } from './admin-static.js'

let base: string
let serve: AdminStaticHandler

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'mb-admin-static-'))
  const dir = join(base, 'admin')
  mkdirSync(join(dir, 'static/js'), { recursive: true })
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>admin</title>')
  writeFileSync(join(dir, 'static/js/app.123.js'), 'console.log(1)')
  writeFileSync(join(dir, 'platform-config.json'), '{}')
  writeFileSync(join(base, 'secret.txt'), 'outside')
  serve = createAdminStatic(dir)
})

afterAll(() => rmSync(base, { recursive: true, force: true }))

const get = (path: string, method = 'GET') => serve(new Request(`http://mb.test${path}`, { method }))

describe('admin static hosting', () => {
  it('leaves non-admin paths to the API', async () => {
    expect(await get('/')).toBeNull()
    expect(await get('/api/admin/storage-targets')).toBeNull()
    expect(await get('/administrator')).toBeNull()
  })

  it('serves index.html (no-cache) and hashed assets (immutable)', async () => {
    const index = (await get('/admin/'))!
    expect(index.status).toBe(200)
    expect(index.headers.get('content-type')).toContain('text/html')
    expect(index.headers.get('cache-control')).toBe('no-cache')
    expect(await index.text()).toContain('<title>admin</title>')
    expect(index.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(index.headers.get('x-frame-options')).toBe('DENY')

    const js = (await get('/admin/static/js/app.123.js'))!
    expect(js.headers.get('content-type')).toContain('text/javascript')
    expect(js.headers.get('cache-control')).toContain('immutable')

    // 文件名不带哈希：升级后必须拿到新内容
    expect((await get('/admin/platform-config.json'))!.headers.get('cache-control')).toBe('no-cache')
  })

  it('redirects the bare mount to the trailing-slash path', async () => {
    const res = (await get('/admin?x=1'))!
    expect(res.status).toBe(308)
    expect(res.headers.get('location')).toBe('/admin/?x=1')
  })

  it.each(['/admin/..%2fsecret.txt', '/admin/static/%00x', '/admin/missing.js', '/admin/static/'])('refuses %s', async (path) => {
    const res = (await get(path))!
    expect(res.status).toBe(404)
    expect(await res.text()).not.toContain('outside')
  })

  it.each(['/admin/../secret.txt', '/admin/%2e%2e/secret.txt'])('%s is normalised out of /admin/ by the URL parser and never served from disk', async (path) => {
    expect(await get(path)).toBeNull()
  })

  it('answers HEAD without a body and rejects writes', async () => {
    const head = (await get('/admin/', 'HEAD'))!
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
    expect((await get('/admin/', 'POST'))!.status).toBe(405)
  })
})
