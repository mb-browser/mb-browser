import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { LOG_EVENTS, SERVER_PRODUCT_ID } from '@mb-browser/shared'
import { authMiddleware } from './middleware/auth.js'
import { accessLogMiddleware } from './middleware/access-log.js'
import { apiErrorHandler } from './middleware/error-handler.js'
import { logPersistMiddleware } from './middleware/log-persist.js'
import { requestContextMiddleware, type ApiEnv } from './middleware/request-context.js'
import { createD1PersistSink, archivePendingAppLogMonths, pruneHotAppLogs, pruneColdAppLogArchives } from './lib/app-logs.js'
import { runCronSteps } from './lib/cron-steps.js'
import { pruneRuntimeTables } from './lib/runtime-retention.js'
import { getLogPersistLevels } from './lib/log-levels.js'
import { apiLogger, runWithRequestLogPersist } from './lib/logger.js'
import { authRouter } from './routes/auth.js'
import { oauthRouter } from './routes/auth-oauth.js'
import { mePreferencesRouter } from './routes/me-preferences.js'
import { meInboxRouter } from './routes/me-inbox.js'
import { browsersRouter } from './routes/browsers.js'
import { browserSharesRouter } from './routes/browser-shares.js'
import { browserMessagesRouter } from './routes/browser-messages.js'
import { browserDataRouter } from './routes/browser-data.js'
import { instancesRouter } from './routes/instances.js'
import { syncRouter } from './routes/sync.js'
import { clientRouter } from './routes/client.js'
import { storageTargetsRouter } from './routes/storage-targets.js'
import { usersRouter } from './routes/users.js'
import { settingsRouter } from './routes/settings.js'
import { browserCredentialsRouter } from './routes/browser-credentials.js'
import { browserSyncRouter } from './routes/browser-sync.js'
import { browserConfigRouter } from './routes/browser-config.js'
import { geoLookupTemplatesRouter } from './routes/geo-lookup-templates.js'
import { adminGeoLookupTemplatesRouter } from './routes/admin-geo-lookup-templates.js'
import { adminBrowserTagsRouter } from './routes/admin-browser-tags.js'
import { adminBrowserGroupsRouter } from './routes/admin-browser-groups.js'
import { adminBrowserSnapshotsRouter } from './routes/admin-browser-snapshots.js'
import { adminBrowserCloneRouter } from './routes/admin-browser-clone.js'
import { adminBrowserOwnerRouter } from './routes/admin-browser-owner.js'
import { adminMessagesRouter } from './routes/admin-messages.js'
import { adminAuditRouter } from './routes/admin-audit.js'
import { browserCloneRouter } from './routes/browser-clone.js'
import { browserTakeoverRouter } from './routes/browser-takeover.js'
import { browserPackageLicensesRouter } from './routes/browser-package-licenses.js'
import { adminLocksRouter } from './routes/admin-locks.js'
import { browserTagsRouter } from './routes/browser-tags.js'
import { browserGroupsRouter } from './routes/browser-groups.js'
import { browserMetadataRouter } from './routes/browser-metadata.js'
import { browserExtensionsRouter } from './routes/browser-extensions.js'
import { proxyProfilesRouter } from './routes/proxy-profiles.js'
import { packageLicensesRouter } from './routes/package-licenses.js'
import { adminPackageLicensesRouter } from './routes/admin-package-licenses.js'
import { createBrowserBatchRouter } from './routes/browser-batch.js'
import { setupRouter } from './routes/setup.js'
import { adminOpsRouter } from './routes/admin-ops.js'
import { adminMetricsRouter } from './routes/admin-metrics.js'
import { adminLogsRouter } from './routes/admin-logs.js'
import { adminClientLogsRouter } from './routes/admin-client-logs.js'
import { pruneClientLogUploads } from './lib/client-logs.js'
import { buildPublicHealth } from './lib/health-check.js'
import { pruneDatabaseBackups, runDatabaseBackup } from './lib/database-backup.js'
import { alertEnv, notifyAlert } from './lib/alerts.js'
import { collectAdminMetrics } from './lib/metrics.js'
import { sweepOrphanBrowserPrefixes } from './lib/browser-purge.js'
import { sweepStaleStaging } from './lib/bundle-staging.js'
import { gcOrphanExtensions } from './lib/extension-gc.js'
import { runErrorRateAlert } from './lib/error-rate.js'

/**
 * ADR-025：API 应用本体，不引用任何运行时。
 * 运行入口：`worker.ts`（Cloudflare）与 `apps/server`（Node 自建）。
 * 入口负责注入 `DB`、`STORAGE` 与按请求的 `CLIENT_IP`，并按计划调用 `runScheduledTask`。
 */
type AppEnv = ApiEnv

export const app = new Hono<AppEnv>()

app.use('*', cors({ exposeHeaders: ['X-Request-Id'] }))
// traceId/请求级 logger 必须最先绑定；onError 也依赖它。
app.use('*', requestContextMiddleware)
// 绑定 D1 log persist（含未鉴权 login，便于登录失败落库）
app.use('/api/*', logPersistMiddleware)
// Admin 根路径登录/刷新（不在 /api/* 下）
app.use('/login', logPersistMiddleware)
app.use('/refresh-token', logPersistMiddleware)
// 访问日志在鉴权前，401/403 也能记录耗时与状态。
app.use('/api/*', accessLogMiddleware)
app.use('/login', accessLogMiddleware)
app.use('/refresh-token', accessLogMiddleware)
// JWT 中间件必须先于 /api/auth 路由执行（change-password、/me 依赖 authUser）。
app.use('/api/*', authMiddleware)
// pure-admin-thin 期望 POST /login 与 POST /refresh-token 位于 API 根路径
app.route('/', authRouter)
// ADR-023：第三方登录（providers / start / callback / exchange 在 authMiddleware 的公开名单里）
app.route('/api/auth/oauth', oauthRouter)
app.route('/api/auth', authRouter)

app.get('/', (c) => {
  return c.json({
    product: SERVER_PRODUCT_ID,
    name: 'mb-browser-api',
    version: '0.2.2',
    status: 'ok',
  })
})

app.get('/health', async (c) => {
  const health = await buildPublicHealth(c.env)
  const httpStatus = health.status === 'unhealthy' ? 503 : 200
  return c.json(health, httpStatus)
})

app.route('/api/setup', setupRouter)
app.route('/api/me/preferences', mePreferencesRouter)
app.route('/api/me/inbox', meInboxRouter)
app.route('/api/client', clientRouter)
app.route('/api/admin/users', usersRouter)
app.route('/api/admin/settings', settingsRouter)
app.route('/api/admin/ops', adminOpsRouter)
app.route('/api/admin/metrics', adminMetricsRouter)
app.route('/api/admin/logs', adminLogsRouter)
app.route('/api/admin/client-logs', adminClientLogsRouter)
app.route('/api/admin/storage-targets', storageTargetsRouter)
app.route('/api/admin/locks', adminLocksRouter)
app.route('/api/browsers', browsersRouter)
app.route('/api/browsers', browserSharesRouter)
app.route('/api/browsers', browserMessagesRouter)
app.route('/api/browsers', browserCloneRouter)
app.route('/api/browsers', browserTakeoverRouter)
app.route('/api/browsers', browserPackageLicensesRouter)
app.route('/api/browsers', browserCredentialsRouter)
app.route('/api/browsers', browserDataRouter)
app.route('/api/browsers', browserSyncRouter)
app.route('/api/browsers', browserConfigRouter)
app.route('/api/browsers', browserMetadataRouter)
app.route('/api/browsers', browserExtensionsRouter)
app.route('/api/proxy-profiles', proxyProfilesRouter)
app.route('/api/package-licenses', packageLicensesRouter)
app.route('/api/admin/package-licenses', adminPackageLicensesRouter)
app.route('/api/browsers', createBrowserBatchRouter('user'))
app.route('/api/browser-tags', browserTagsRouter)
app.route('/api/browser-groups', browserGroupsRouter)
app.route('/api/admin/browser-tags', adminBrowserTagsRouter)
app.route('/api/admin/browser-groups', adminBrowserGroupsRouter)
app.route('/api/admin/browsers', adminBrowserSnapshotsRouter)
app.route('/api/admin/browsers', adminBrowserCloneRouter)
app.route('/api/admin/browsers', adminBrowserOwnerRouter)
app.route('/api/admin/browsers', createBrowserBatchRouter('admin'))
app.route('/api/admin/messages', adminMessagesRouter)
app.route('/api/admin/audit', adminAuditRouter)
app.route('/api/geo-lookup-templates', geoLookupTemplatesRouter)
app.route('/api/admin/geo-lookup-templates', adminGeoLookupTemplatesRouter)
app.route('/api/instances', instancesRouter)
app.route('/api/sync', syncRouter)

app.onError(apiErrorHandler)

/** 计划任务：每 15 分钟错误率告警；每天 03:00（UTC）维护与备份。 */
export type ScheduledTask = 'error_rate' | 'daily'

export const SCHEDULED_TASK_CRONS: Record<ScheduledTask, string> = {
  error_rate: '*/15 * * * *',
  daily: '0 3 * * *',
}

/** 请求 / 任务结束后仍需继续执行的 Promise 的登记处（Worker 的 ExecutionContext 满足它）。 */
export interface BackgroundTasks {
  waitUntil: (promise: Promise<unknown>) => void
}

export function runScheduledTask(task: ScheduledTask, env: Env, ctx: BackgroundTasks): Promise<void> {
  return task === 'error_rate' ? handleErrorRateTick(env, ctx) : handleScheduled(env, ctx)
}

async function handleErrorRateTick(env: Env, ctx: BackgroundTasks): Promise<void> {
  const persistLevels = await getLogPersistLevels(env.DB)
  const sink = createD1PersistSink(env.DB, p => ctx.waitUntil(p), persistLevels)
  await runWithRequestLogPersist(sink, () => runErrorRateAlert(env))
}

async function handleScheduled(env: Env, ctx: BackgroundTasks): Promise<void> {
  const persistLevels = await getLogPersistLevels(env.DB)
  const sink = createD1PersistSink(env.DB, p => ctx.waitUntil(p), persistLevels)
  await runWithRequestLogPersist(sink, () => runDailyMaintenance(env))
}

/**
 * 每日维护。各子任务经 runCronSteps 逐项隔离——任何一步抛错只告警，不影响后续步骤。
 * 各步内部的「业务失败」（如备份返回 ok:false）按原有 kind 告警、不再抛错，避免同一失败发两条告警。
 */
async function runDailyMaintenance(env: Env): Promise<void> {
  const now = new Date()
  await runCronSteps([
    {
      name: 'db_backup',
      run: async () => {
        const result = await runDatabaseBackup(env)
        if (!result.ok) {
          await notifyAlert(alertEnv(env), {
            kind: 'db_backup_fail',
            title: 'Database backup failed',
            body: result.error ?? 'unknown',
            at: new Date().toISOString(),
            ctx: { prefix: result.prefix, error: result.error ?? 'unknown' },
          })
        }
      },
    },
    { name: 'db_backup_prune', run: () => pruneDatabaseBackups(env, Date.now()) },
    {
      // 每天补归档所有已结束、尚未归档的月份（不限于 1 日），失败的月份次日重试
      name: 'app_logs_archive',
      run: async () => {
        const result = await archivePendingAppLogMonths(env.DB, env.STORAGE, now)
        if (!result.ok && result.failed) {
          await notifyAlert(alertEnv(env), {
            kind: 'log_archive_fail',
            title: 'App logs monthly archive failed',
            body: result.failed.error,
            at: new Date().toISOString(),
            ctx: { yyyyMm: result.failed.yyyyMm, key: result.failed.key, error: result.failed.error },
          })
        }
      },
    },
    // 只删除已归档且超过 45 天的热库日志
    { name: 'app_logs_prune_hot', run: () => pruneHotAppLogs(env.DB, now.getTime()) },
    { name: 'app_logs_prune_cold', run: () => pruneColdAppLogArchives(env.STORAGE, now) },
    // 诊断包 30 天保留，失败由下次 Cron 继续收敛
    { name: 'client_logs_prune', run: () => pruneClientLogUploads(env.STORAGE, now.getTime()) },
    {
      // D1 已删除但 R2 仍残留的 Browser 前缀（删除时 purge 失败 / 历史遗留）
      name: 'orphan_browser_sweep',
      run: async () => {
        // 开关 / 空表 / 孤儿占比异常时不删除，经 alert 告警；每次删除由 log 逐条留痕
        const sweep = await sweepOrphanBrowserPrefixes(env.STORAGE, env.DB, now.getTime(), {
          alert: payload => notifyAlert(alertEnv(env), payload),
          log: apiLogger,
        })
        if (sweep.purged.length > 0) {
          apiLogger.info(LOG_EVENTS.browserPurge, 'orphan browser prefixes purged', {
            purged: sweep.purged.length,
            scanned: sweep.scanned,
            orphans: sweep.orphans,
          })
        }
      },
    },
    {
      // 上传暂存后未 push（客户端崩溃 / push 前断网）留下的 bundle-staging
      name: 'bundle_staging_sweep',
      run: async () => {
        const staging = await sweepStaleStaging(env.STORAGE, env.DB, now.getTime())
        if (staging.deleted > 0)
          apiLogger.info(LOG_EVENTS.syncStagingSweep, 'stale bundle staging removed', staging)
      },
    },
    {
      // ADR-020：无人引用（且写入满 1h）的扩展 final 对象 + 24h 前残留的 staging
      name: 'extension_gc',
      run: async () => {
        const gc = await gcOrphanExtensions(env.STORAGE, env.DB, now.getTime())
        if (gc.finalDeleted > 0 || gc.stagingDeleted > 0) {
          apiLogger.info(LOG_EVENTS.extensionGc, 'browser extension objects pruned', {
            finalDeleted: gc.finalDeleted,
            stagingDeleted: gc.stagingDeleted,
            scannedFinal: gc.scannedFinal,
          })
        }
      },
    },
    {
      // 崩溃实例置 stopped、删除 30 天前的已停止实例、sync_log / takeover_requests 按保留期清理。
      // 必须在 stale 告警之前，避免 24h 前就已崩溃的实例每天重复告警。
      name: 'runtime_tables_prune',
      run: async () => {
        const pruned = await pruneRuntimeTables(env.DB, now.getTime())
        apiLogger.info(LOG_EVENTS.cronStep, 'runtime tables pruned', { ...pruned })
      },
    },
    {
      // 聚合一条 stale 告警，避免按实例刷 webhook
      name: 'heartbeat_stale_alert',
      run: async () => {
        const metrics = await collectAdminMetrics(env.DB, Date.now())
        if (metrics.staleHeartbeatCount > 0) {
          await notifyAlert(alertEnv(env), {
            kind: 'heartbeat_stale',
            title: 'Stale instance heartbeats',
            body: `${metrics.staleHeartbeatCount} of ${metrics.activeInstanceCount} active instance(s) missed heartbeat (>2m)`,
            at: new Date().toISOString(),
            ctx: {
              staleHeartbeatCount: metrics.staleHeartbeatCount,
              activeInstanceCount: metrics.activeInstanceCount,
            },
          })
        }
      },
    },
  ], {
    onFailure: async (step) => {
      await notifyAlert(alertEnv(env), {
        kind: 'cron_step_fail',
        title: `Daily maintenance step failed: ${step.name}`,
        body: step.error ?? 'unknown',
        at: new Date().toISOString(),
        ctx: { step: step.name, durationMs: step.durationMs, error: step.error ?? 'unknown' },
      })
    },
  })
}
