import { existsSync, readdirSync, readFileSync } from 'node:fs'
import type { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import type { ActorRouteAppEnv } from '../test/actor-route-harness.js'
import { createActorRouteHarness } from '../test/actor-route-harness.js'
import { createMockR2Bucket } from '../test/mock-r2-bucket.js'
import { createBrowserBatchRouter } from './browser-batch.js'
import { adminAuditRouter } from './admin-audit.js'
import { adminBrowserCloneRouter } from './admin-browser-clone.js'
import { adminBrowserGroupsRouter } from './admin-browser-groups.js'
import { adminBrowserOwnerRouter } from './admin-browser-owner.js'
import { adminBrowserSnapshotsRouter } from './admin-browser-snapshots.js'
import { adminBrowserTagsRouter } from './admin-browser-tags.js'
import { adminClientLogsRouter } from './admin-client-logs.js'
import { adminGeoLookupTemplatesRouter } from './admin-geo-lookup-templates.js'
import { adminLocksRouter } from './admin-locks.js'
import { adminLogsRouter } from './admin-logs.js'
import { adminMessagesRouter } from './admin-messages.js'
import { adminMetricsRouter } from './admin-metrics.js'
import { adminOpsRouter } from './admin-ops.js'
import { adminPackageLicensesRouter } from './admin-package-licenses.js'
import { cloudflareAccountsRouter } from './cloudflare-accounts.js'
import { settingsRouter } from './settings.js'
import { usersRouter } from './users.js'

/**
 * `/api/admin/*` 的横切鉴权矩阵。
 *
 * 每个 admin router 都在自己文件里 `use('*', adminOnlyMiddleware)`，这是**逐文件**
 * 的约定，没有集中登记处。少挂一个不会报错、不会影响其他测试，只会静默地把
 * admin 能力暴露给普通用户 —— 所以这里用一张表把「哪些 router 必须守卫」固定下来，
 * 并让清单本身可自检（见最后一个 describe）。
 */

interface AdminEntry {
  /** 源文件名，用于清单自检。`browser-batch.ts` 是 admin 变体，单独标注。 */
  file: string
  /** 挂载前缀，必须与 `src/index.ts` 里的 `app.route()` 完全一致。 */
  prefix: string
  mount: (app: Hono<ActorRouteAppEnv>) => void
}

const ADMIN_ENTRIES: AdminEntry[] = [
  { file: 'admin-audit.ts', prefix: '/api/admin/audit', mount: app => app.route('/api/admin/audit', adminAuditRouter) },
  { file: 'admin-browser-clone.ts', prefix: '/api/admin/browsers', mount: app => app.route('/api/admin/browsers', adminBrowserCloneRouter) },
  { file: 'admin-browser-groups.ts', prefix: '/api/admin/browser-groups', mount: app => app.route('/api/admin/browser-groups', adminBrowserGroupsRouter) },
  { file: 'admin-browser-owner.ts', prefix: '/api/admin/browsers', mount: app => app.route('/api/admin/browsers', adminBrowserOwnerRouter) },
  { file: 'admin-browser-snapshots.ts', prefix: '/api/admin/browsers', mount: app => app.route('/api/admin/browsers', adminBrowserSnapshotsRouter) },
  { file: 'admin-browser-tags.ts', prefix: '/api/admin/browser-tags', mount: app => app.route('/api/admin/browser-tags', adminBrowserTagsRouter) },
  { file: 'admin-client-logs.ts', prefix: '/api/admin/client-logs', mount: app => app.route('/api/admin/client-logs', adminClientLogsRouter) },
  { file: 'admin-geo-lookup-templates.ts', prefix: '/api/admin/geo-lookup-templates', mount: app => app.route('/api/admin/geo-lookup-templates', adminGeoLookupTemplatesRouter) },
  { file: 'admin-locks.ts', prefix: '/api/admin/locks', mount: app => app.route('/api/admin/locks', adminLocksRouter) },
  { file: 'admin-logs.ts', prefix: '/api/admin/logs', mount: app => app.route('/api/admin/logs', adminLogsRouter) },
  { file: 'admin-messages.ts', prefix: '/api/admin/messages', mount: app => app.route('/api/admin/messages', adminMessagesRouter) },
  { file: 'admin-metrics.ts', prefix: '/api/admin/metrics', mount: app => app.route('/api/admin/metrics', adminMetricsRouter) },
  { file: 'admin-ops.ts', prefix: '/api/admin/ops', mount: app => app.route('/api/admin/ops', adminOpsRouter) },
  { file: 'admin-package-licenses.ts', prefix: '/api/admin/package-licenses', mount: app => app.route('/api/admin/package-licenses', adminPackageLicensesRouter) },
  // admin 变体与用户变体同文件，靠参数区分，见 index.ts 的两处 app.route
  { file: 'browser-batch.ts', prefix: '/api/admin/browsers', mount: app => app.route('/api/admin/browsers', createBrowserBatchRouter('admin')) },
  // 文件名不带 admin- 前缀，但挂载在 /api/admin 下（历史命名）
  { file: 'cloudflare-accounts.ts', prefix: '/api/admin/cloudflare-accounts', mount: app => app.route('/api/admin/cloudflare-accounts', cloudflareAccountsRouter) },
  { file: 'settings.ts', prefix: '/api/admin/settings', mount: app => app.route('/api/admin/settings', settingsRouter) },
  { file: 'users.ts', prefix: '/api/admin/users', mount: app => app.route('/api/admin/users', usersRouter) },
]

function harnessFor(entry: AdminEntry) {
  const harness = createActorRouteHarness((app) => {
    entry.mount(app)
  })
  // 与真实环境对齐：admin 路由读诊断包会用到 R2；缺绑定会导致 500，
  // 日志里堆栈会被误读成「守卫坏了」。这里给一个空实现，让放行后的路径安静下来。
  ;(harness.env as unknown as { BROWSERS_BUCKET: unknown }).BROWSERS_BUCKET = createMockR2Bucket()
  return harness
}

describe('every /api/admin router is guarded by adminOnlyMiddleware', () => {
  it.each(ADMIN_ENTRIES.map(entry => [entry.file, entry] as const))(
    '%s rejects a signed-in non-admin with 403',
    async (_file, entry) => {
      const harness = harnessFor(entry)
      const user = harness.addUser('plain-user', 'user')

      const res = await harness.request(user, 'GET', entry.prefix)

      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: 'Forbidden' })
    },
  )

  it.each(ADMIN_ENTRIES.map(entry => [entry.file, entry] as const))(
    '%s rejects an anonymous caller with 403',
    async (_file, entry) => {
      // 真实链路上匿名请求会先被 authMiddleware 挡成 401；这里跳过 JWT 层单独验证
      // router 自身的守卫——它不能依赖上游一定设置了 authUser。
      const harness = harnessFor(entry)

      const res = await harness.request(null, 'GET', entry.prefix)

      expect(res.status).toBe(403)
    },
  )

  it.each(ADMIN_ENTRIES.map(entry => [entry.file, entry] as const))(
    '%s lets an admin through the guard',
    async (_file, entry) => {
      const harness = harnessFor(entry)
      const admin = harness.addUser('root', 'admin')

      const res = await harness.request(admin, 'GET', entry.prefix)

      // 具体状态由各路由自己的查询决定（缺 R2 绑定之类会是 500），
      // 这里只断言「守卫没有拦 admin」——403 就说明 adminOnly 误判了角色。
      expect(res.status).not.toBe(403)
    },
  )
})

describe('admin route inventory stays in sync with the matrix', () => {
  const routesDir = new URL('./', import.meta.url)

  it('covers every admin-*.ts source file', () => {
    const files = readdirSync(routesDir)
      .filter(name => name.startsWith('admin-') && name.endsWith('.ts') && !name.includes('.test.'))
      .sort()
    const covered = new Set(ADMIN_ENTRIES.map(entry => entry.file))
    expect(files.filter(file => !covered.has(file))).toEqual([])
  })

  it('covers every /api/admin mount point declared in index.ts', () => {
    // 派生自源码而不是手抄：index.ts 新增一个 /api/admin 挂载点而没进矩阵，这里就红。
    const indexTs = new URL('../index.ts', routesDir)
    const indexJs = new URL('../index.js', routesDir)
    const source = readFileSync(existsSync(indexTs) ? indexTs : indexJs, 'utf8')
    const mounted = new Set(
      [...source.matchAll(/app\.route\('(\/api\/admin\/[^']*)'/g)].map(match => match[1]!),
    )
    expect(mounted.size).toBeGreaterThan(0)
    const covered = new Set(ADMIN_ENTRIES.map(entry => entry.prefix))
    expect([...mounted].filter(prefix => !covered.has(prefix)).sort()).toEqual([])
  })

  it('has no stale entries pointing at files that no longer exist', () => {
    const files = new Set(readdirSync(routesDir))
    for (const entry of ADMIN_ENTRIES)
      expect(files.has(entry.file), `${entry.file} referenced by the matrix but missing on disk`).toBe(true)
  })
})
