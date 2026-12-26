import { app } from 'electron'
import { resolveMachineId } from '@mb-browser/core'
import { createMinIntervalGate } from '@mb-browser/shared'
import { buildDiagnosticsZip, flushAppLogs } from './app-log.js'
import { runtimeHolder } from './runtime-holder.js'
import { desktopSettingsStore, getSettings } from './settings-store.js'

export type DiagnosticsUploadReason = 'crash' | 'manual'

/**
 * 崩溃触发的自动上传限频。循环里反复出现的 unhandledRejection / 子进程退出
 * 否则每次都会打一个诊断包上传（每个最多 15 MB）。手动上传不受限。
 */
const CRASH_UPLOAD_MIN_INTERVAL_MS = 10 * 60_000
const crashUploadGate = createMinIntervalGate(CRASH_UPLOAD_MIN_INTERVAL_MS)

/**
 * 仅在用户显式勾选 diagnosticsUpload 且已登录时上传。
 * 任何失败都只记本地日志，绝不影响崩溃处理/退出。
 */
export async function uploadDiagnosticsIfEnabled(reason: DiagnosticsUploadReason): Promise<boolean> {
  const settings = getSettings()
  if (settings.diagnosticsUpload !== true || !settings.accessToken)
    return false
  // 限频放在同意与登录检查之后：未同意时的崩溃不应占掉之后的额度
  if (reason === 'crash' && !crashUploadGate.tryEnter()) {
    console.log('[Diagnostics] skipped: a crash bundle was uploaded recently')
    return false
  }

  try {
    // 崩溃当行可能还在写队列里；给磁盘/队列更宽的窗口，避免诊断包漏掉最后几行
    await flushAppLogs(1_500)
    const zip = await buildDiagnosticsZip()
    await runtimeHolder.get().api.uploadDiagnostics(zip, {
      reason,
      appVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      machineId: resolveMachineId(desktopSettingsStore),
    })
    console.log(`[Diagnostics] uploaded after ${reason}`)
    return true
  }
  catch (err) {
    console.warn('[Diagnostics] upload failed', err)
    return false
  }
}