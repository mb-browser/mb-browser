export interface ProxyEnv {
  API_ORIGIN: string
  /** 与 Worker 相同的 secret；配置后才向 Worker 透传真实客户端 IP。 */
  PROXY_SHARED_SECRET?: string
}

/**
 * 将 Pages 请求转发到 Worker（解决浏览器直连 workers.dev 失败 / 部分 DNS 环境）
 */
export async function proxyToApi(
  request: Request,
  env: ProxyEnv,
  pathname: string,
): Promise<Response> {
  const origin = (env.API_ORIGIN || '').replace(/\/+$/, '')
  if (!origin) {
    return new Response(JSON.stringify({ error: 'API_ORIGIN is not configured on Pages' }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    })
  }

  const incoming = new URL(request.url)
  const target = new URL(pathname + incoming.search, `${origin}/`)

  const headers = new Headers(request.headers)
  headers.delete('host')
  // Worker 只认 Authorization: Bearer，不读 cookie；Pages 域下的 cookie 不必离开本站
  headers.delete('cookie')
  headers.set('x-forwarded-host', incoming.host)
  headers.set('x-forwarded-proto', incoming.protocol.replace(':', ''))

  // 转发到 Worker 是子请求，Worker 看到的 CF-Connecting-IP 不一定是浏览器的地址。
  // 这两个头只能由代理写入：先删掉客户端自带的，否则它们会原样到达 Worker。
  headers.delete('x-mb-client-ip')
  headers.delete('x-mb-proxy-secret')
  const proxySecret = env.PROXY_SHARED_SECRET?.trim()
  const clientIp = request.headers.get('cf-connecting-ip')?.trim()
  if (proxySecret && clientIp) {
    headers.set('x-mb-client-ip', clientIp)
    headers.set('x-mb-proxy-secret', proxySecret)
  }

  const init: RequestInit = {
    method: request.method,
    headers,
    redirect: 'manual',
  }
  if (request.method !== 'GET' && request.method !== 'HEAD')
    init.body = request.body

  const upstream = await fetch(target, init)
  const out = new Headers(upstream.headers)
  out.delete('access-control-allow-origin')
  out.delete('access-control-allow-credentials')
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: out,
  })
}
