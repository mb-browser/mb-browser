import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { freshClientLogin } from './helpers/api.js'
import { launchDesktopApp } from './helpers/electron-app.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')

/**
 * `--background` 启动不建主窗口；此后任何窗口作为唯一窗口关闭时，不应触发 window-all-closed → quit。
 * 这里在主进程里开关一个隐藏窗口来触发这条路径。
 */
test('background start survives its only window closing', async () => {
  test.setTimeout(120_000)
  const runtime = await loadRuntimeState()
  const client = await freshClientLogin(runtime.apiBaseUrl)
  await writeDesktopSettings(runtime, client)
  const electronApp = await launchDesktopApp({
    runtime,
    cdpPort: 19_640 + Math.floor(Math.random() * 40),
    desktopRoot,
    launcher: 'fake',
    extraArgs: ['--background'],
  })
  let exited = false
  electronApp.process().once('exit', () => {
    exited = true
  })
  try {
    expect(await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0)
    // 开一个隐藏窗口再关掉：它是唯一窗口，关闭即触发 window-all-closed；未进入后台模式时进程会退出
    await electronApp.evaluate(async ({ BrowserWindow }) => {
      const win = new BrowserWindow({ show: false })
      await new Promise<void>((resolve) => {
        win.once('closed', () => resolve())
        win.close()
      })
    })
    await new Promise(resolve => setTimeout(resolve, 5_000))
    expect(exited).toBe(false)
    // 仍可响应：进程活着且没有控制面板窗口
    expect(await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0)
  }
  finally {
    await electronApp.close().catch(() => {})
  }
})
