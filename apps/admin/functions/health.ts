import { proxyToApi, type ProxyEnv } from './_lib/proxy'

type Ctx = {
  request: Request
  env: ProxyEnv
}

export async function onRequest(context: Ctx): Promise<Response> {
  return proxyToApi(context.request, context.env, '/health')
}
