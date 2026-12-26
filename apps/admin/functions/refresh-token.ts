import { proxyToApi, type ProxyEnv } from './_lib/proxy'

type Ctx = {
  request: Request
  env: ProxyEnv
}

export async function onRequest(context: Ctx): Promise<Response> {
  if (context.request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
        'access-control-allow-headers': context.request.headers.get('access-control-request-headers') || 'authorization,content-type',
        'access-control-max-age': '86400',
      },
    })
  }
  return proxyToApi(context.request, context.env, '/refresh-token')
}
