import { createServer } from 'node:http'
import type { Browser } from 'playwright'

/** ADR-020 E2E：本地探针页（扩展 content script 只匹配 127.0.0.1/localhost）。 */

export interface ProbePageServer {
  url: string
  port: number
  close: () => Promise<void>
}

export async function serveProbePage(): Promise<ProbePageServer> {
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html')
    res.end('<!doctype html><html><body>MB-PROBE-PAGE</body></html>')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('probe server failed to bind')
  return {
    url: `http://127.0.0.1:${address.port}/`,
    port: address.port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()))
    }),
  }
}

/**
 * 打开探针页并返回扩展注入标记文本；未注入则抛错。
 *
 * 注意：页面读完后**不能关闭**——新 profile 里它常是唯一标签页，
 * 关掉等于替用户关闭 Chromium 窗口，会让「窗口关闭同步管线」与
 * 面板 Stop 并发（会导致 stop 卡数分钟）。该页留给 Stop 关闭。
 * 启动后 session 恢复可能仍在关闭初始标签，newPage/goto 会偶发 detached，
 * 按 browseExampleSite 同样的方式重试。
 */
export async function readExtensionMarker(browser: Browser, url: string): Promise<string> {
  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    const context = browser.contexts()[0]
    if (!context || !browser.isConnected()) {
      lastError = new Error('no browser context for extension probe')
      await new Promise(resolve => setTimeout(resolve, 1_000))
      continue
    }
    let page
    try {
      page = await context.newPage()
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      await page.waitForSelector('#mb-ext-marker', { timeout: 30_000 })
      return (await page.textContent('#mb-ext-marker')) ?? ''
    }
    catch (err) {
      lastError = err
      // 失败页及时清掉，避免堆积；成功页保留
      await page?.close().catch(() => {})
      await new Promise(resolve => setTimeout(resolve, 1_000))
    }
  }
  throw lastError
}