import { describe, expect, it } from 'vitest'
import { createActorRouteHarness } from '../test/actor-route-harness.js'
import { createMockR2Bucket } from '../test/mock-r2-bucket.js'
import { browserCloneRouter } from './browser-clone.js'
import { browserConfigRouter } from './browser-config.js'
import { browserCredentialsRouter } from './browser-credentials.js'
import { browserDataRouter } from './browser-data.js'
import { browserMetadataRouter } from './browser-metadata.js'
import { browserPackageLicensesRouter } from './browser-package-licenses.js'

/**
 * `/api/browsers/:id/*` 的越权矩阵。
 *
 * 每个子路由都要先过 `requireBrowserAccess`：不可见 → 404 `browser_not_found`，
 * 可见但缺能力 → 403 `forbidden`。这是逐 handler 的约定，漏一处的后果是
 * 「别人的 Browser 能被读出配置 / 被写入 / 被克隆」，而类型检查与其它测试都不会发现。
 *
 * 断言用**业务码**而不是只看状态码：漏守卫时内部很可能也返回 404（比如 bundle 不存在），
 * 只有 `browser_not_found` / `forbidden` 这两个码能证明是守卫拦下的。
 */

interface RouteCase {
  method: 'GET' | 'PUT' | 'POST'
  /** 路径里的 `:id` 会被替换成真实 Browser id。 */
  path: string
  /** 该路由要求的能力；`use` 对只读共享开放，`manage`/`clone` 不开放。 */
  capability: 'use' | 'manage' | 'clone'
}

const ROUTES: RouteCase[] = [
  { method: 'GET', path: '/api/browsers/:id/browser-config', capability: 'use' },
  { method: 'PUT', path: '/api/browsers/:id/browser-config', capability: 'manage' },
  { method: 'GET', path: '/api/browsers/:id/config-audit', capability: 'use' },
  { method: 'GET', path: '/api/browsers/:id/proxy-profile', capability: 'use' },
  { method: 'GET', path: '/api/browsers/:id/launch-secrets', capability: 'use' },
  { method: 'GET', path: '/api/browsers/:id/metadata', capability: 'use' },
  { method: 'PUT', path: '/api/browsers/:id/metadata', capability: 'manage' },
  { method: 'GET', path: '/api/browsers/:id/metadata-audit', capability: 'use' },
  { method: 'GET', path: '/api/browsers/:id/storage-state', capability: 'use' },
  { method: 'PUT', path: '/api/browsers/:id/storage-state', capability: 'use' },
  { method: 'GET', path: '/api/browsers/:id/manifest', capability: 'use' },
  { method: 'PUT', path: '/api/browsers/:id/manifest', capability: 'use' },
  { method: 'GET', path: '/api/browsers/:id/bundle', capability: 'use' },
  { method: 'POST', path: '/api/browsers/:id/upload-credentials', capability: 'use' },
  { method: 'POST', path: '/api/browsers/:id/download-credentials', capability: 'use' },
  { method: 'POST', path: '/api/browsers/:id/sync-complete', capability: 'use' },
  { method: 'POST', path: '/api/browsers/:id/package-licenses', capability: 'manage' },
  { method: 'POST', path: '/api/browsers/:id/package-licenses/:licenseId/abandon', capability: 'manage' },
  { method: 'POST', path: '/api/browsers/:id/clone', capability: 'clone' },
]

const PLACEHOLDER_LICENSE = '00000000-0000-4000-8000-000000000000'

function createHarness() {
  const harness = createActorRouteHarness((app) => {
    app.route('/api/browsers', browserConfigRouter)
    app.route('/api/browsers', browserMetadataRouter)
    app.route('/api/browsers', browserDataRouter)
    app.route('/api/browsers', browserCredentialsRouter)
    app.route('/api/browsers', browserPackageLicensesRouter)
    app.route('/api/browsers', browserCloneRouter)
  })
  // 与真实环境对齐：部分子路由会读写 R2
  ;(harness.env as unknown as { BROWSERS_BUCKET: unknown }).BROWSERS_BUCKET = createMockR2Bucket()
  return harness
}

function concrete(path: string, browserId: string): string {
  return path.replace(':id', browserId).replace(':licenseId', PLACEHOLDER_LICENSE)
}

const routeLabel = (route: RouteCase): string => `${route.method} ${route.path}`
const labelled = ROUTES.map(route => [routeLabel(route), route] as const)

describe('sensitive /api/browsers/:id routes', () => {
  it.each(labelled)('%s is actually registered', (_label, route) => {
    const harness = createHarness()
    const registered = new Set(harness.app.routes.map(r => `${r.method} ${r.path}`))
    expect(registered.has(routeLabel(route))).toBe(true)
  })

  it.each(labelled)('%s hides the browser from a stranger (404 browser_not_found)', async (_label, route) => {
    const harness = createHarness()
    const owner = harness.addUser('owner')
    const stranger = harness.addUser('stranger')
    const browserId = harness.addBrowser('private', owner.sub)

    const res = await harness.request(stranger, route.method, concrete(route.path, browserId))

    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ code: 'browser_not_found' })
  })

  // shared 角色只有 use：读得到，改不了。这组同时验证「能力映射」与「守卫真的按能力判断」。
  const manageRoutes = ROUTES.filter(route => route.capability !== 'use')

  it.each(manageRoutes.map(route => [routeLabel(route), route] as const))(
    '%s rejects a use-only share with 403 forbidden',
    async (_label, route) => {
      const harness = createHarness()
      const owner = harness.addUser('owner')
      const guest = harness.addUser('guest')
      const browserId = harness.addBrowser('shared', owner.sub)
      harness.d1.raw
        .prepare('INSERT INTO browser_shares (browser_id, user_id) VALUES (?, ?)')
        .run(browserId, guest.sub)

      const res = await harness.request(guest, route.method, concrete(route.path, browserId))

      expect(res.status).toBe(403)
      expect(await res.json()).toMatchObject({ error: 'Forbidden', code: 'forbidden' })
    },
  )

  it('lets a use-only share read the config (guard allows, capability is enough)', async () => {
    const harness = createHarness()
    const owner = harness.addUser('owner')
    const guest = harness.addUser('guest')
    const browserId = harness.addBrowser('shared', owner.sub)
    harness.d1.raw
      .prepare('INSERT INTO browser_shares (browser_id, user_id) VALUES (?, ?)')
      .run(browserId, guest.sub)

    const res = await harness.request(guest, 'GET', `/api/browsers/${browserId}/metadata`)

    expect(res.status).not.toBe(403)
    expect(await res.json()).not.toMatchObject({ code: 'browser_not_found' })
  })

  it('lets the owner through on a write route', async () => {
    const harness = createHarness()
    const owner = harness.addUser('owner')
    const browserId = harness.addBrowser('mine', owner.sub)

    const res = await harness.request(owner, 'PUT', `/api/browsers/${browserId}/metadata`, {
      name: 'renamed',
      tagIds: [],
    })

    expect(res.status).not.toBe(403)
    expect(await res.json()).not.toMatchObject({ code: 'forbidden' })
  })
})
