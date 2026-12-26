import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'

export async function connectCloakBrowser(
  port: number,
  timeoutMs = 90_000,
): Promise<Browser> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown

  while (Date.now() < deadline) {
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
      // 残留/启动中的 browser 可能返回空上下文；关闭并等待下一次重连。
      if (browser.contexts().length === 0) {
        await browser.close().catch(() => {})
        throw new Error('CDP connected but no browser context')
      }
      return browser
    }
    catch (err) {
      lastError = err
      await new Promise(resolve => setTimeout(resolve, 500))
    }
  }

  throw new Error(
    `CloakBrowser CDP not ready on port ${port}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  )
}

export async function browseExampleSite(browser: Browser): Promise<void> {
  // 首次启动可能还在恢复/关闭初始标签；newPage 本身也可能因 context 关闭而失败。
  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    const context = browser.contexts()[0]
    if (!context || !browser.isConnected()) {
      lastError = new Error('No browser context from CDP')
      await new Promise(resolve => setTimeout(resolve, 1_000))
      continue
    }

    let page: Page | undefined
    try {
      page = await context.newPage()
      await page.goto('https://example.com', { waitUntil: 'domcontentloaded', timeout: 60_000 })
      await page.waitForSelector('body p', { timeout: 30_000 })
      return
    }
    catch (err) {
      lastError = err
      await page?.close().catch(() => {})
      await new Promise(resolve => setTimeout(resolve, 500))
    }
  }
  throw lastError
}

export async function waitForRestoredUrl(
  browser: Browser,
  urlPart: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const context = browser.contexts()[0]
    if (context) {
      for (const page of context.pages()) {
        if (page.url().includes(urlPart))
          return
      }
    }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  throw new Error(`Expected restored tab containing "${urlPart}"`)
}

export async function readBrowserLocaleHints(
  browser: Browser,
): Promise<{ timezone: string, userAgent: string, locale: string, language: string, languages: readonly string[] }> {
  // 首次启动的页面可能正在导航/恢复；newPage 或 evaluate 都可能遇到 context 关闭。
  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    const context = browser.contexts()[0]
    if (!context || !browser.isConnected()) {
      lastError = new Error('No browser context from CDP')
      await new Promise(resolve => setTimeout(resolve, 1_000))
      continue
    }

    let page: Page | undefined
    try {
      page = await context.newPage()
      return await page.evaluate(() => ({
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        locale: Intl.DateTimeFormat().resolvedOptions().locale,
        language: navigator.language,
        languages: navigator.languages,
        userAgent: navigator.userAgent,
      }))
    }
    catch (err) {
      lastError = err
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    finally {
      await page?.close().catch(() => {})
    }
  }
  throw lastError
}
