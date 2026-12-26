import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser } from '@mb-browser/shared'
import test from '@playwright/test'
import { createBrowser, deleteBrowser, freshClientLogin, type LoginResult } from './helpers/api.js'
import { launchDesktopApp, waitForHomePage } from './helpers/electron-app.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'
import { expectRendered } from './helpers/visibility.js'

/**
 * 首页与创建弹窗的「结构壳」必须真的被渲染出来。
 *
 * 每条断言都要求元素可见且有非零布局盒 —— 重构把元素删掉、折叠成 0 高度、
 * 或者被 `v-if` 关在门外，都会在这里失败，失败信息直接点名是哪个壳。
 * 不比对像素：见 helpers/visibility.ts 的说明。
 */

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const CDP_PORT = 19_550 + Math.floor(Math.random() * 40)

test.describe.configure({ mode: 'serial' })

test.describe('desktop ui shell', () => {
  test('home toolbar, browser row, batch bar and create dialog keep a real layout box', async () => {
    test.setTimeout(600_000)

    const runtime = await loadRuntimeState()
    let client: LoginResult | undefined
    let browser: Browser | undefined
    let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined

    try {
      client = await freshClientLogin(runtime.apiBaseUrl)
      browser = await createBrowser(runtime.apiBaseUrl, client.accessToken, `e2e-shell-${Date.now()}`)
      await writeDesktopSettings(runtime, client)
      electronApp = await launchDesktopApp({
        runtime,
        cdpPort: CDP_PORT,
        desktopRoot,
        // 本用例不连 CDP，固定端口只会和并行用例抢
        env: { MB_BROWSER_E2E_CDP_PORT: '' },
      })

      const panel = await waitForHomePage(electronApp)

      // 首页壳：计数、新建、搜索、刷新
      await expectRendered(panel.getByTestId('browser-count'), '首页 Browser 计数')
      await expectRendered(panel.getByTestId('browser-create-button'), '新建按钮')
      await expectRendered(panel.getByTestId('browser-search-filter'), '搜索框')
      await expectRendered(panel.getByTestId('browser-refresh-button'), '刷新按钮')

      // 行：先按名字过滤，再滚进视口（长列表会把目标行推出可视区，但不应推出布局）
      await panel.getByTestId('browser-search-filter').fill(browser.name)
      const row = panel.getByTestId(`browser-row-${browser.id}`)
      await row.scrollIntoViewIfNeeded()
      await expectRendered(row, 'Browser 行')
      await expectRendered(row.getByTestId(`browser-sync-status-${browser.id}`), '行内状态胶囊')
      await expectRendered(row.getByTestId('browser-more-actions'), '行内更多操作')
      await expectRendered(row.getByTestId('browser-start-button'), '行内启动按钮')

      // 选中 → 批量工具栏出现，按钮也要有真实尺寸（容易在重排时被压扁）
      await row.getByTestId(`browser-select-${browser.id}`).check()
      const toolbar = panel.getByTestId('browser-batch-toolbar')
      await expectRendered(toolbar, '批量工具栏')
      await expectRendered(toolbar.getByTestId('browser-batch-selected'), '批量计数')
      await expectRendered(toolbar.getByTestId('browser-batch-start'), '批量启动按钮')
      await expectRendered(toolbar.getByTestId('browser-batch-clear'), '批量清除按钮')
      await panel.getByTestId('browser-batch-clear').click()

      // 创建弹窗：壳、名称输入、页签、保存
      await panel.getByTestId('browser-create-button').click()
      await expectRendered(panel.getByTestId('browser-create-dialog'), '创建弹窗壳')
      await expectRendered(panel.getByTestId('browser-create-name'), '名称输入')
      await expectRendered(panel.getByTestId('browser-tab-config'), '配置页签')
      await expectRendered(panel.getByTestId('browser-dialog-save'), '保存按钮')
      await panel.getByTestId('browser-dialog-close').click()
      await panel.getByTestId('browser-create-dialog').waitFor({ state: 'detached', timeout: 30_000 })
    }
    finally {
      await electronApp?.close().catch(() => {})
      if (browser && client)
        await deleteBrowser(runtime.apiBaseUrl, client.accessToken, browser.id).catch(() => {})
    }
  })
})
