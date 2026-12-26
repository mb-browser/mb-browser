import { app, BrowserWindow } from 'electron'
import { join } from 'node:path'
import type { TakeoverRequest } from '@mb-browser/shared'
import {
  BrowserController,
  resolveMachineId,
  resolveNodePlatform,
} from '@mb-browser/core'
import { cloakBrowserLauncher } from './cloak-browser-launcher.js'
import { createE2eFakeLauncher } from './e2e-launcher.js'
import { resolveProxyCoreBin } from './proxy-core-bin.js'
import { desktopSettingsStore } from './settings-store.js'
import { runtimeHolder } from './runtime-holder.js'
import { isAppShuttingDown } from './shutdown-state.js'
import { promptFullBackup } from './full-backup-prompt.js'
import { tMain } from './locale.js'
import { showSystemNotification } from './system-notifications.js'
import { flashMainWindowAttention, showMainWindow } from './window-manager.js'

export function resolveBrowsersDir(): string {
  const override = process.env.MB_BROWSER_BROWSERS_DIR?.trim()
  if (override)
    return override
  return join(app.getPath('userData'), 'browsers')
}

function notifyInstancesChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed() && !win.webContents.isDestroyed())
        win.webContents.send('instances:changed')
    }
    catch {
      // webContents 可能在检查与发送之间被销毁
    }
  }
}

/**
 * A 端系统通知（窗口内决策条仍保留）。
 * core 已按 requestId 去重，这里再加一层防止窗口重建后重复。
 */
async function showTakeoverNotification(request: TakeoverRequest): Promise<void> {
  let browserName = request.browserId
  try {
    const browser = await runtimeHolder.get().api.getBrowser(request.browserId)
    browserName = browser.name
  }
  catch {
    // 查不到名称时回退到 id
  }

  showSystemNotification({
    title: tMain('takeover.title'),
    body: tMain('takeover.body', {
      device: request.fromInstanceId,
      name: browserName,
    }),
    dedupeKey: `takeover:${request.id}`,
    onClick: () => showMainWindow(),
  })
}

// E2E 才允许假 launcher 与短 timings，生产环境变量缺失时走原路径
const e2eEnabled = process.env.MB_BROWSER_E2E === '1'
const useFakeLauncher = e2eEnabled && process.env.MB_BROWSER_E2E_FAKE_LAUNCHER === '1'
const fastTimings = e2eEnabled && process.env.MB_BROWSER_E2E_FAST_TIMINGS === '1'
  ? {
      heartbeatIntervalMs: 2_000,
      takeoverPollIntervalMs: 1_000,
      stopProcessWaitMs: 300,
      windowCloseFlushMaxMs: 300,
      windowCloseFlushExtendedMs: 300,
      windowCloseFlushPollMs: 50,
      windowCloseTerminateGracefulMs: 300,
      terminateGracefulMs: 300,
      contextCloseWaitMs: 500,
      postExitDelayMs: 10,
      storageSyncInitialDelayMs: 500,
      storageSyncIntervalMs: 5_000,
    }
  : undefined

export const browserManager = new BrowserController({
  getRuntime: () => runtimeHolder.get(),
  getBrowsersDir: () => resolveBrowsersDir(),
  getMachineId: () => resolveMachineId(desktopSettingsStore),
  getPlatform: () => resolveNodePlatform(process.platform),
  launcher: useFakeLauncher ? createE2eFakeLauncher() : cloakBrowserLauncher,
  getProxyCoreBin: () => resolveProxyCoreBin(),
  timings: fastTimings,
  onInstancesChanged: () => {
    notifyInstancesChanged()
    trayRefresh?.()
  },
  isShuttingDown: isAppShuttingDown,
  onFullBackupPrompt: reason => promptFullBackup(reason),
  onTakeoverIncoming: (payload) => {
    for (const win of BrowserWindow.getAllWindows()) {
      try {
        if (!win.isDestroyed() && !win.webContents.isDestroyed())
          win.webContents.send('takeover:incoming', payload)
      }
      catch {
        // webContents 可能在检查与发送之间被销毁
      }
    }
    void showTakeoverNotification(payload.request)
    flashMainWindowAttention()
  },
})

let trayRefresh: (() => void) | null = null

export function setTrayRefresh(handler: () => void): void {
  trayRefresh = handler
}

export function resetBrowserRuntime(): void {
  runtimeHolder.reset()
}

export type { RunningInstance } from '@mb-browser/core'
