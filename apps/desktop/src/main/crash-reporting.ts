import { app, crashReporter } from 'electron'
import { createCrashReporter, resolveMachineId } from '@mb-browser/core'
import { uploadDiagnosticsIfEnabled } from './diagnostics-upload.js'
import { desktopSettingsStore, getSettings } from './settings-store.js'
import { runtimeHolder } from './runtime-holder.js'

/** 必须在 app ready 前尽早启动，才能捕获早期原生崩溃。 */
export function startCrashReporter(): void {
  crashReporter.start({
    productName: 'MB Browser',
    companyName: 'MB Browser',
    uploadToServer: false,
    compress: true,
  })
}

/** 安装 main 进程 / 渲染进程 / 子进程的崩溃捕获；仅登录后上报。 */
export function installCrashReporting(): void {
  const reporter = createCrashReporter({
    api: runtimeHolder.get().api,
    isEnabled: () => Boolean(getSettings().accessToken),
    environment: {
      appVersion: app.getVersion(),
      electronVersion: process.versions.electron,
      platform: process.platform,
      arch: process.arch,
      machineId: resolveMachineId(desktopSettingsStore),
      homeDir: app.getPath('home'),
    },
    onError: (err) => {
      console.warn('[Crash] report failed', err)
    },
  })

  process.on('uncaughtException', (err) => {
    console.error('[Crash] uncaught exception', err)
    reporter({
      kind: 'uncaught_exception',
      message: err.message,
      stack: err.stack,
    })
    // 至少留 1s 给崩溃上报；若已同意诊断上传，最多再等 3s。
    void Promise.all([
      Promise.race([
        uploadDiagnosticsIfEnabled('crash'),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 3_000)),
      ]),
      new Promise<void>(resolve => setTimeout(resolve, 1_000)),
    ]).finally(() => app.exit(1))
  })

  process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason))
    console.error('[Crash] unhandled rejection', err)
    reporter({
      kind: 'unhandled_rejection',
      message: err.message,
      stack: err.stack,
    })
    void uploadDiagnosticsIfEnabled('crash')
  })

  app.on('render-process-gone', (_event, _webContents, details) => {
    if (details.reason === 'clean-exit')
      return
    console.error('[Crash] render process gone', details)
    reporter({
      kind: 'render_process_gone',
      message: `renderer gone: ${details.reason}`,
      processType: 'renderer',
      reason: details.reason,
      exitCode: details.exitCode,
    })
    void uploadDiagnosticsIfEnabled('crash')
  })

  app.on('child-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit')
      return
    console.error('[Crash] child process gone', details)
    reporter({
      kind: 'child_process_gone',
      message: `child process gone: ${details.type}/${details.reason}`,
      processType: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
    })
    void uploadDiagnosticsIfEnabled('crash')
  })

  // Electron 的 lastCrashReport 每次启动都会返回同一条；服务端按 crashId 去重
  const lastCrash = crashReporter.getLastCrashReport()
  if (lastCrash) {
    reporter({
      kind: 'previous_crash',
      message: `previous crash ${lastCrash.id}`,
      crashId: lastCrash.id,
      occurredAt: lastCrash.date.toISOString(),
    })
  }
}
