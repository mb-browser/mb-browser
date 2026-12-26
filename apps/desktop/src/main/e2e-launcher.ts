import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BrowserContext } from 'playwright-core'
import type { BrowserLauncher } from '@mb-browser/core'

/**
 * E2E 快层专用假 launcher：不启动 Chromium，只生成可被 precheck/同步
 * 识别的最小 profile，并返回形状兼容的 BrowserContext。
 * 仅在 MB_BROWSER_E2E=1 且 MB_BROWSER_E2E_FAKE_LAUNCHER=1 时启用；
 * 真实会话恢复仍由 browser-sync.spec（real launcher）覆盖。
 */
export function createE2eFakeLauncher(): BrowserLauncher {
  return {
    async launch({ browserDir, onProgress }) {
      onProgress?.('launching_browser')
      const defaultDir = join(browserDir, 'Default')
      await mkdir(defaultDir, { recursive: true })
      await writeFile(join(defaultDir, 'Preferences'), JSON.stringify({ e2e_fake: true }))
      await writeFile(join(defaultDir, 'Last Session'), 'e2e-fake-session')

      let closed = false
      const page = {
        isClosed: () => closed,
        url: () => 'about:blank',
        on: () => page,
        off: () => page,
        mainFrame: () => ({}),
        close: async () => {
          closed = true
        },
      }
      const context = {
        browser: () => null,
        pages: () => (closed ? [] : [page]),
        on: () => context,
        off: () => context,
        storageState: async () => ({ cookies: [], origins: [] }),
        close: async () => {
          closed = true
        },
      } as unknown as BrowserContext

      return {
        context,
        pid: null,
        watchShutdown: () => () => {},
        close: async () => {
          closed = true
        },
      }
    },
  }
}
