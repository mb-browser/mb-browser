import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { freshClientLogin } from './helpers/api.js'
import { launchDesktopApp, spawnDesktopProcess, waitForHomePage } from './helpers/electron-app.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')

/**
 * 第二次启动不再起第二个进程——新进程立即退出，已有进程恢复并聚焦控制面板。
 */
test('a second launch exits and focuses the existing window', async () => {
  test.setTimeout(180_000)
  const runtime = await loadRuntimeState()
  const client = await freshClientLogin(runtime.apiBaseUrl)
  await writeDesktopSettings(runtime, client)
  const options = { runtime, cdpPort: 19_580 + Math.floor(Math.random() * 40), desktopRoot, launcher: 'fake' as const }
  const electronApp = await launchDesktopApp(options)
  try {
    const panel = await waitForHomePage(electronApp)
    // 先隐藏窗口（模拟关闭面板后留在托盘），第二次启动应把它重新显示出来
    await electronApp.evaluate(({ BrowserWindow }) => {
      for (const w of BrowserWindow.getAllWindows())
        w.hide()
    })

    const second = await spawnDesktopProcess({ ...options, cdpPort: options.cdpPort + 1 })
    const exitCode = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => resolve(-1), 30_000)
      second.once('exit', (code) => {
        clearTimeout(timer)
        resolve(code)
      })
    })
    expect(exitCode).toBe(0)

    await expect.poll(() => electronApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().filter(w => w.isVisible()).length), { timeout: 30_000 }).toBe(1)
    await expect(panel.getByRole('heading', { name: /Browsers|浏览器/ })).toBeVisible()
  }
  finally {
    await electronApp.close().catch(() => {})
  }
})
