import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { BrowserContext } from 'playwright-core'
import type { BrowserLauncher } from '../browser/browser-launcher.js'

export function createMockBrowserLauncher(): BrowserLauncher {
  return {
    async launch({ browserDir }) {
      await mkdir(join(browserDir, 'Default'), { recursive: true })

      let closed = false
      const page = {
        isClosed: () => closed,
        url: () => 'https://example.com/e2e',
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
        storageState: async () => ({
          cookies: [{ name: 'e2e', value: 'session', domain: 'example.com', path: '/' }],
          origins: [],
        }),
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
