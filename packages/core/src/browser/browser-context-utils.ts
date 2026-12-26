import type { BrowserContext } from 'playwright-core'
import { coreChild } from '../diagnostics/logger.js'
import { isBrowserProcessRunning } from './process-exit.js'

const BLANK_URLS = new Set(['about:blank', 'about:empty', 'chrome://newtab/'])

export function isBlankPageUrl(url: string): boolean {
  return BLANK_URLS.has(url)
}

/** launchPersistentContext 得到的持久化 context 在打开期间 browser() === null。 */
export function isContextOpen(context: BrowserContext): boolean {
  try {
    const browser = context.browser()
    if (browser)
      return browser.isConnected()
    return context.pages().some(page => !page.isClosed())
  }
  catch {
    return false
  }
}

export async function waitForContextClosed(
  context: BrowserContext,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isContextOpen(context))
      return
    await new Promise(resolve => setTimeout(resolve, 200))
  }
}

function listLivePages(context: BrowserContext) {
  return context.pages().filter(page => !page.isClosed())
}

function listRestoredPages(context: BrowserContext) {
  return listLivePages(context).filter((page) => {
    try {
      return !isBlankPageUrl(page.url())
    }
    catch {
      return false
    }
  })
}

async function closeBlankPages(context: BrowserContext): Promise<void> {
  for (const page of listLivePages(context)) {
    try {
      if (isBlankPageUrl(page.url()))
        await page.close().catch(() => {})
    }
    catch {
      // 恢复期间 page 可能已不存在
    }
  }
}

/**
 * launchPersistentContext + --restore-last-session 之后，等待 Chromium 重新打开
 * 已保存的标签页；若仍残留 blank（未滤掉 about:blank 时）则关掉。
 *
 * @returns 已恢复的非空白页数量；0 表示原生未恢复（由调用方打开起始页）。
 */
export async function settleRestoredSession(
  context: BrowserContext,
  maxWaitMs = 10_000,
  pollMs = 300,
): Promise<number> {
  const startedAt = Date.now()
  const deadline = startedAt + maxWaitMs
  let pageOpened = false
  let blankClosed = false
  let stableSince = 0
  let lastCount = 0

  const onPage = () => {
    pageOpened = true
  }
  context.on('page', onPage)

  try {
    while (Date.now() < deadline) {
      const restored = listRestoredPages(context)
      if (restored.length > 0) {
        if (!blankClosed || listLivePages(context).some((page) => {
          try {
            return isBlankPageUrl(page.url())
          }
          catch {
            return false
          }
        })) {
          await closeBlankPages(context)
          blankClosed = true
        }

        // 标签数稳定一小段再返回，避免刚恢复一半就结束
        if (restored.length === lastCount) {
          if (stableSince === 0)
            stableSince = Date.now()
          else if (Date.now() - stableSince >= Math.min(400, pollMs * 2)) {
            coreChild({ phase: 'SessionRestore' }).info('session.restore.ok', 'restored tabs', {
              tabs: restored.length,
              blankClosed,
              elapsedMs: Date.now() - startedAt,
            })
            return restored.length
          }
        }
        else {
          lastCount = restored.length
          stableSince = Date.now()
        }
      }

      if (pageOpened) {
        pageOpened = false
        await new Promise(resolve => setTimeout(resolve, pollMs))
        continue
      }

      await new Promise(resolve => setTimeout(resolve, pollMs))
    }

    const finalRestored = listRestoredPages(context)
    if (finalRestored.length > 0) {
      await closeBlankPages(context)
      coreChild({ phase: 'SessionRestore' }).info('session.restore.ok', 'restored tabs', {
        tabs: finalRestored.length,
        elapsedMs: Date.now() - startedAt,
      })
      return finalRestored.length
    }

    const live = listLivePages(context)
    const urls = live.map((page) => {
      try {
        const url = page.url() || '(empty)'
        return url.length <= 96 ? url : `${url.slice(0, 96)}…`
      }
      catch {
        return '(url-error)'
      }
    })
    coreChild({ phase: 'SessionRestore' }).warn('session.restore.timeout', 'native restore timed out; no non-blank tabs', {
      elapsedMs: Date.now() - startedAt,
      live: live.length,
      urls,
    })
    return 0
  }
  finally {
    context.off('page', onPage)
  }
}

function attachBrowserShutdownWatch(
  context: BrowserContext,
  onShutdown: () => void,
): void {
  let fired = false
  const once = () => {
    if (fired)
      return
    fired = true
    onShutdown()
  }

  context.on('close', once)

  const browser = context.browser()
  browser?.on('disconnected', once)

  const onPageClose = () => {
    setTimeout(() => {
      if (!isContextOpen(context))
        once()
    }, 300)
  }

  const bindPage = (page: import('playwright-core').Page) => {
    page.on('close', onPageClose)
  }

  context.on('page', bindPage)
  for (const page of context.pages())
    bindPage(page)
}

/**
 * macOS 上可靠检测 CloakBrowser 关闭：用户点窗口关闭按钮时 Playwright `close`
 * 常常不触发，因此额外轮询绑定到 browserDir 的 Chromium 进程。
 */
export function startBrowserLifecycleWatch(options: {
  context: BrowserContext
  browserDir: string
  onShutdown: () => void
  pollIntervalMs?: number
}): () => void {
  const { context, browserDir, onShutdown, pollIntervalMs = 400 } = options
  let disposed = false
  let fired = false

  const once = () => {
    if (disposed || fired)
      return
    fired = true
    dispose()
    onShutdown()
  }

  attachBrowserShutdownWatch(context, once)

  const watchStartedAt = Date.now()
  const startupGraceMs = 3000
  let sawProcess = false
  let inactiveTicks = 0

  const timer = setInterval(() => {
    void (async () => {
      if (disposed || fired)
        return

      const contextOpen = isContextOpen(context)
      const processRunning = await isBrowserProcessRunning(browserDir)
      const livePages = context.pages().filter(page => !page.isClosed())

      if (processRunning)
        sawProcess = true

      if (!processRunning && sawProcess && Date.now() - watchStartedAt > startupGraceMs) {
        once()
        return
      }

      if (!contextOpen || livePages.length === 0) {
        inactiveTicks++
        if (inactiveTicks >= 2 && Date.now() - watchStartedAt > startupGraceMs) {
          once()
          return
        }
      }
      else {
        inactiveTicks = 0
      }
    })()
  }, pollIntervalMs)

  function dispose(): void {
    disposed = true
    clearInterval(timer)
  }

  return dispose
}
