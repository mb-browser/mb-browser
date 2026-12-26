import { request as httpRequest, type Agent as HttpAgent } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici'
import { SocksProxyAgent } from 'socks-proxy-agent'
import type { ResolvedLaunchProxy } from '@mb-browser/shared'

export interface ProxyFetchOptions {
  method?: string
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
  /** 代理连接超时；默认按 timeoutMs 推导（5–25s）。 */
  connectTimeoutMs?: number
  /** 网络错误重试次数（HTTP 4xx/5xx 不重试）；默认 0。 */
  retries?: number
  /** 重试间隔；默认 250ms。 */
  retryDelayMs?: number
  fetchImpl?: typeof globalThis.fetch
}

function buildProxyUrl(proxy: ResolvedLaunchProxy): string {
  const server = proxy.server.includes('://') ? proxy.server : `http://${proxy.server}`
  const url = new URL(server)
  if (proxy.username)
    url.username = proxy.username
  if (proxy.password)
    url.password = proxy.password
  return url.toString()
}

function isSocksProxy(server: string): boolean {
  return /^socks[45]?s?:\/\//i.test(server) || /^socks[45]?$/i.test(server.split(':')[0] ?? '')
}

function normalizeProxyServer(server: string): string {
  if (server.includes('://'))
    return server
  return `http://${server}`
}

function createProxyDispatcher(proxy: ResolvedLaunchProxy, connectTimeoutMs: number): Dispatcher {
  return new ProxyAgent({ uri: buildProxyUrl(proxy), connectTimeout: connectTimeoutMs }) as Dispatcher
}

/**
 * `SocksProxyAgent` 是 `http.Agent`，不是 undici Dispatcher，只能配 node:http(s) 用。
 * `socks5://` / `socks://` 改成 `socks5h://`：目标域名交给代理解析，与 Chromium 对 SOCKS5 的行为一致，
 * 本机 DNS 也不会看到查询。
 */
function createSocksAgent(proxy: ResolvedLaunchProxy, connectTimeoutMs: number): SocksProxyAgent {
  const url = new URL(buildProxyUrl(proxy))
  if (/^socks5?:$/i.test(url.protocol))
    url.protocol = 'socks5h:'
  return new SocksProxyAgent(url, { timeout: connectTimeoutMs })
}

const MAX_SOCKS_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
/** geo / 出口探测的响应都很小；设上限防止异常端点把内存撑满。 */
const MAX_SOCKS_RESPONSE_BYTES = 4 * 1024 * 1024

interface NodeRequestInit {
  method: string
  headers?: Record<string, string>
  body?: string
  signal: AbortSignal
}

function requestOnce(
  url: URL,
  agent: HttpAgent,
  init: NodeRequestInit,
): Promise<{ status: number, statusText: string, headers: Headers, body: Buffer }> {
  return new Promise((resolve, reject) => {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    const req = send(url, {
      method: init.method,
      headers: init.headers,
      agent,
      signal: init.signal,
    }, (res) => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_SOCKS_RESPONSE_BYTES) {
          req.destroy(new Error('fetchThroughProxy: response too large'))
          return
        }
        chunks.push(chunk)
      })
      res.on('error', reject)
      res.on('end', () => {
        const headers = new Headers()
        for (const [key, value] of Object.entries(res.headers)) {
          if (Array.isArray(value))
            value.forEach(item => headers.append(key, item))
          else if (value !== undefined)
            headers.set(key, value)
        }
        resolve({
          status: res.statusCode ?? 0,
          statusText: res.statusMessage ?? '',
          headers,
          body: Buffer.concat(chunks),
        })
      })
    })
    req.on('error', reject)
    req.end(init.body)
  })
}

/** 经 `http.Agent` 发请求并包成 WHATWG Response；跟随重定向，每一跳都走同一个代理。 */
async function fetchWithNodeAgent(url: string, agent: HttpAgent, init: NodeRequestInit): Promise<Response> {
  let current = new URL(url)
  let method = init.method
  let body = init.body
  for (let hop = 0; ; hop++) {
    const res = await requestOnce(current, agent, { ...init, method, body })
    const location = res.headers.get('location')
    if (REDIRECT_STATUSES.has(res.status) && location) {
      if (hop >= MAX_SOCKS_REDIRECTS)
        throw new Error('fetchThroughProxy: too many redirects')
      current = new URL(location, current)
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET'
        body = undefined
      }
      continue
    }
    // 204 / 304 等状态不允许带 body
    const nullBody = res.status === 204 || res.status === 205 || res.status === 304
    return new Response(nullBody ? null : new Uint8Array(res.body), {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    })
  }
}

export async function fetchThroughProxy(
  url: string,
  proxy: ResolvedLaunchProxy | null | undefined,
  options: ProxyFetchOptions = {},
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? 15_000
  // undici 默认 connect timeout 为 10s；慢出口下可能先于总超时失败。
  const connectTimeoutMs = options.connectTimeoutMs
    ?? Math.min(Math.max(timeoutMs, 5_000), 25_000)
  const attempts = 1 + Math.max(0, Math.floor(options.retries ?? 0))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let dispatcher: Dispatcher | null = null
  let socksAgent: SocksProxyAgent | null = null

  try {
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const fetchImpl = options.fetchImpl
        if (fetchImpl) {
          return await fetchImpl(url, {
            method: options.method ?? 'GET',
            headers: options.headers,
            body: options.body,
            signal: controller.signal,
          })
        }

        if (!proxy?.server) {
          return await globalThis.fetch(url, {
            method: options.method ?? 'GET',
            headers: options.headers,
            body: options.body,
            signal: controller.signal,
          })
        }

        if (isSocksProxy(proxy.server)) {
          socksAgent ??= createSocksAgent(proxy, connectTimeoutMs)
          return await fetchWithNodeAgent(url, socksAgent, {
            method: options.method ?? 'GET',
            headers: options.headers,
            body: options.body,
            signal: controller.signal,
          })
        }

        dispatcher ??= createProxyDispatcher({
          ...proxy,
          server: normalizeProxyServer(proxy.server),
        }, connectTimeoutMs)

        return await undiciFetch(url, {
          method: options.method ?? 'GET',
          headers: options.headers,
          body: options.body,
          signal: controller.signal,
          dispatcher,
        }) as unknown as Response
      }
      catch (error) {
        if (attempt >= attempts - 1 || controller.signal.aborted)
          throw error
        await new Promise(resolve => setTimeout(resolve, options.retryDelayMs ?? 250))
      }
    }
    throw new Error('fetchThroughProxy: retry loop exhausted')
  }
  finally {
    clearTimeout(timer)
    socksAgent?.destroy()
  }
}
