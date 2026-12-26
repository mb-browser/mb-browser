import type { Browser, BrowserContext, Page } from 'playwright'
import { createServer } from 'node:http'

/**
 * 本地「站点数据持久化」探针页：写入 Cookie（普通 + HttpOnly）、localStorage、IndexedDB，
 * 重启/跨节点后校验三份数据是否都还在（不只是标签页 URL 恢复）。
 * 只监听 127.0.0.1，不依赖外网；跨节点场景用 SSH -R 把该端口反向转发给远端浏览器。
 */

export const PERSIST_LS_KEY = 'mb.persist.token'
export const PERSIST_IDB_NAME = 'mb-persist'
export const PERSIST_IDB_STORE = 'kv'
export const PERSIST_COOKIE_PLAIN = 'mb_persist'
export const PERSIST_COOKIE_HTTP_ONLY = 'mb_http_only'

export interface PersistPageServer {
  /** 不带 token：只返回页面，不重设 Cookie（用于重启/跨节点后校验） */
  url: string
  /** 带 token：响应头 Set-Cookie 写入普通 + HttpOnly 两个 Cookie */
  seedUrl: (token: string) => string
  /** 本机监听端口（跨节点时用于 SSH 反向转发） */
  port: number
  close: () => Promise<void>
}

export async function servePersistencePage(): Promise<PersistPageServer> {
  const server = createServer((req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
    const token = parsed.searchParams.get('token')
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    if (token) {
      res.setHeader('set-cookie', [
        `${PERSIST_COOKIE_PLAIN}=${token}; Path=/; Max-Age=3600; SameSite=Lax`,
        `${PERSIST_COOKIE_HTTP_ONLY}=${token}; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax`,
      ])
    }
    res.end('<!doctype html><html><body><h1 id="mb-persist-page">MB-PERSIST</h1></body></html>')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('persistence server failed to bind')
  const base = `http://127.0.0.1:${address.port}/`
  return {
    url: base,
    seedUrl: token => `${base}?token=${encodeURIComponent(token)}`,
    port: address.port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()))
    }),
  }
}

/** 打开页面并等待就绪；成功页保留不关（关掉可能替用户关闭 Chromium 窗口，干扰 Stop 管线）。 */
export async function openPersistencePage(browser: Browser, url: string): Promise<Page> {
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
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      await page.waitForSelector('#mb-persist-page', { timeout: 30_000 })
      return page
    }
    catch (err) {
      lastError = err
      await page?.close().catch(() => {})
      await new Promise(resolve => setTimeout(resolve, 1_000))
    }
  }
  throw lastError
}

export async function writeLocalStorage(page: Page, token: string): Promise<void> {
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [PERSIST_LS_KEY, token] as const)
}

export async function writeIndexedDb(page: Page, token: string): Promise<void> {
  await page.evaluate(([dbName, storeName, value]) => new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(dbName, 1)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(storeName))
        req.result.createObjectStore(storeName)
    }
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      const db = req.result
      const tx = db.transaction(storeName, 'readwrite')
      tx.objectStore(storeName).put(value, 'token')
      tx.oncomplete = () => {
        db.close()
        resolve()
      }
      tx.onerror = () => reject(tx.error)
    }
  }), [PERSIST_IDB_NAME, PERSIST_IDB_STORE, token] as const)
}

export async function readLocalStorage(page: Page): Promise<string | null> {
  return page.evaluate(key => localStorage.getItem(key), PERSIST_LS_KEY)
}

export async function readIndexedDb(page: Page): Promise<string | null> {
  return page.evaluate(([dbName, storeName]) => new Promise<string | null>((resolve, reject) => {
    const req = indexedDB.open(dbName)
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(storeName)) {
        db.close()
        resolve(null)
        return
      }
      const tx = db.transaction(storeName, 'readonly')
      const getReq = tx.objectStore(storeName).get('token')
      getReq.onsuccess = () => {
        resolve((getReq.result as string | undefined) ?? null)
      }
      getReq.onerror = () => reject(getReq.error)
      tx.oncomplete = () => db.close()
    }
  }), [PERSIST_IDB_NAME, PERSIST_IDB_STORE] as const)
}

export async function findCookie(context: BrowserContext, name: string) {
  const cookies = await context.cookies()
  return cookies.find(c => c.name === name)
}

/** 在页面里写入 localStorage + IndexedDB，并校验 Cookie/存储确已生效。 */
export async function seedSiteData(browser: Browser, seedUrl: string, token: string): Promise<void> {
  const context = browser.contexts()[0]!
  const page = await openPersistencePage(browser, seedUrl)
  await writeLocalStorage(page, token)
  await writeIndexedDb(page, token)

  const plain = await findCookie(context, PERSIST_COOKIE_PLAIN)
  if (plain?.value !== token)
    throw new Error('seed failed: plain cookie missing')
  const httpOnly = await findCookie(context, PERSIST_COOKIE_HTTP_ONLY)
  if (httpOnly?.value !== token || !httpOnly.httpOnly)
    throw new Error('seed failed: HttpOnly cookie missing')
  const jsCookie = await page.evaluate(() => document.cookie)
  if (!jsCookie.includes(`${PERSIST_COOKIE_PLAIN}=${token}`))
    throw new Error('seed failed: document.cookie missing plain cookie')
  if (await readLocalStorage(page) !== token)
    throw new Error('seed failed: localStorage missing')
  if (await readIndexedDb(page) !== token)
    throw new Error('seed failed: IndexedDB missing')
}

/** 在页面里校验 Cookie（含 HttpOnly）、localStorage、IndexedDB 都恢复为 token。 */
export async function assertSiteDataRestored(browser: Browser, pageUrl: string, token: string): Promise<Page> {
  const context = browser.contexts()[0]!
  const page = await openPersistencePage(browser, pageUrl)

  const stored = await readLocalStorage(page)
  if (stored !== token)
    throw new Error(`localStorage 未恢复：expected ${token}, got ${stored}`)
  const idb = await readIndexedDb(page)
  if (idb !== token)
    throw new Error(`IndexedDB 未恢复：expected ${token}, got ${idb}`)

  const plain = await findCookie(context, PERSIST_COOKIE_PLAIN)
  if (plain?.value !== token)
    throw new Error(`普通 Cookie 未恢复：got ${plain?.value ?? '(missing)'}`)
  const httpOnly = await findCookie(context, PERSIST_COOKIE_HTTP_ONLY)
  if (httpOnly?.value !== token)
    throw new Error(`HttpOnly Cookie 未恢复：got ${httpOnly?.value ?? '(missing)'}`)
  if (!httpOnly.httpOnly)
    throw new Error('HttpOnly Cookie 的 httpOnly 标记丢失')

  const jsCookie = await page.evaluate(() => document.cookie)
  if (!jsCookie.includes(`${PERSIST_COOKIE_PLAIN}=${token}`))
    throw new Error('document.cookie 缺少普通 Cookie')
  if (jsCookie.includes(`${PERSIST_COOKIE_HTTP_ONLY}=`))
    throw new Error('document.cookie 不应读到 HttpOnly Cookie')
  return page
}