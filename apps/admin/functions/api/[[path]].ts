import { proxyToApi, type ProxyEnv } from '../_lib/proxy'

type Ctx = {
  request: Request
  env: ProxyEnv
}

export async function onRequest(context: Ctx): Promise<Response> {
  const url = new URL(context.request.url)
  return proxyToApi(context.request, context.env, url.pathname)
}
