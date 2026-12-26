import { afterEach, describe, expect, it, vi } from 'vitest'
// 只在测试里跨包引用：Pages Function 与 Worker 之间的头约定必须两端一起验证
import { proxyToApi } from '../../../admin/functions/_lib/proxy.js'
import { clientIpFromHeaders } from './rate-limit.js'

const SECRET = 'proxy-shared-secret-0123456789'
const EDGE_IP = '10.9.8.7'

/** 经 Pages Function 转发一次，返回 Worker 侧会解析出的客户端 IP 与实际收到的头。 */
async function throughProxy(
  incoming: Record<string, string>,
  pagesEnv: { API_ORIGIN: string, PROXY_SHARED_SECRET?: string },
  workerSecret?: string,
) {
  let forwarded = new Headers()
  vi.stubGlobal('fetch', vi.fn(async (_url: URL, init: RequestInit) => {
    forwarded = new Headers(init.headers)
    return new Response('{}', { status: 200 })
  }))
  await proxyToApi(new Request('https://admin.test/login', { method: 'POST', headers: incoming, body: '{}' }), pagesEnv, '/login')
  // 子请求到达 Worker 时，平台给的 CF-Connecting-IP 可能是固定地址而不是真实客户端
  forwarded.set('CF-Connecting-IP', EDGE_IP)
  return {
    forwarded,
    ip: clientIpFromHeaders({ get: name => forwarded.get(name) ?? undefined }, workerSecret),
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('Admin same-origin proxy forwards the real client IP', () => {
  const env = { API_ORIGIN: 'https://api.test', PROXY_SHARED_SECRET: SECRET }

  it('secret configured on both sides: the Worker sees the browser IP', async () => {
    const { ip } = await throughProxy({ 'CF-Connecting-IP': '198.51.100.7' }, env, SECRET)
    expect(ip).toBe('198.51.100.7')
  })

  it('a client-supplied X-MB-Client-IP is replaced, not forwarded', async () => {
    const { ip, forwarded } = await throughProxy(
      { 'CF-Connecting-IP': '198.51.100.7', 'X-MB-Client-IP': '203.0.113.99', 'X-MB-Proxy-Secret': 'guess' },
      env,
      SECRET,
    )
    expect(ip).toBe('198.51.100.7')
    expect(forwarded.get('X-MB-Proxy-Secret')).toBe(SECRET)
  })

  it('Pages has no secret: client-supplied proxy headers are stripped and the Worker ignores the rest', async () => {
    const { ip, forwarded } = await throughProxy(
      { 'CF-Connecting-IP': '198.51.100.7', 'X-MB-Client-IP': '203.0.113.99', 'X-MB-Proxy-Secret': SECRET },
      { API_ORIGIN: 'https://api.test' },
      SECRET,
    )
    expect(forwarded.has('X-MB-Client-IP')).toBe(false)
    expect(forwarded.has('X-MB-Proxy-Secret')).toBe(false)
    expect(ip).toBe(EDGE_IP)
  })

  it('secrets differ between Pages and the Worker: the forwarded IP is ignored', async () => {
    const { ip } = await throughProxy({ 'CF-Connecting-IP': '198.51.100.7' }, env, 'another-secret')
    expect(ip).toBe(EDGE_IP)
  })

  it('the Worker has no secret: the forwarded IP is ignored', async () => {
    const { ip } = await throughProxy({ 'CF-Connecting-IP': '198.51.100.7' }, env, undefined)
    expect(ip).toBe(EDGE_IP)
  })

  it('no CF-Connecting-IP on the incoming request: nothing is asserted on the client\'s behalf', async () => {
    const { forwarded } = await throughProxy({ 'X-MB-Client-IP': '203.0.113.99' }, env, SECRET)
    expect(forwarded.has('X-MB-Client-IP')).toBe(false)
    expect(forwarded.has('X-MB-Proxy-Secret')).toBe(false)
  })
})
