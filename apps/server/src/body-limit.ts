/**
 * 请求体大小上限。Cloudflare 在边缘统一限制请求体（100 MB），Node 自建没有这层保护：
 * 不限的话，几个超大请求就能把正文缓冲进内存或写满磁盘。
 *
 * 两档：同步 / 扩展 / 诊断包上传走 `maxUploadBytes`（可配），其余请求（JSON 等）走固定的小上限。
 * 有 Content-Length 时直接比较；分块传输（无 Content-Length）时边读边计数，超限即中止读取。
 */

/** 非上传请求的上限：最大的 JSON 正文（同步 manifest 等）也远小于此。 */
export const MAX_REQUEST_BYTES = 16 * 1024 * 1024

/** 上传类请求的默认上限（可用 MB_MAX_UPLOAD_BYTES 调整）。 */
export const DEFAULT_MAX_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024

const UPLOAD_ROUTES: Array<{ method: string, pattern: RegExp }> = [
  { method: 'PUT', pattern: /^\/api\/browsers\/[^/]+\/sync\/(?:objects|bundle-staging|storage-state-staging)\/[^/]+$/ },
  { method: 'PUT', pattern: /^\/api\/browsers\/[^/]+\/extensions\/staging\/[^/]+$/ },
  { method: 'POST', pattern: /^\/api\/client\/logs$/ },
]

export function isUploadRoute(method: string, pathname: string): boolean {
  return UPLOAD_ROUTES.some(route => route.method === method && route.pattern.test(pathname))
}

export function payloadTooLarge(limit: number): Response {
  return Response.json({ error: `Request body too large (limit ${limit} bytes)`, code: 'payload_too_large' }, { status: 413 })
}

export interface LimitedRequest {
  request: Request
  /** 分块传输时读取过程中是否超限（超限后路由读正文会失败，调用方据此改回 413）。 */
  exceeded: () => boolean
  limit: number
}

/**
 * 声明长度超限 / 非法时直接返回响应；否则返回（可能包了一层计数流的）请求。
 */
export function limitRequestBody(request: Request, maxUploadBytes: number): LimitedRequest | Response {
  const { pathname } = new URL(request.url)
  const limit = isUploadRoute(request.method, pathname) ? maxUploadBytes : MAX_REQUEST_BYTES
  if (!request.body)
    return { request, exceeded: () => false, limit }
  const declared = request.headers.get('content-length')
  if (declared !== null) {
    const size = Number(declared)
    if (!Number.isInteger(size) || size < 0)
      return Response.json({ error: 'Invalid Content-Length' }, { status: 400 })
    // 声明的长度由 HTTP 层强制（多发的字节不会进入正文），无需再计数
    return size > limit ? payloadTooLarge(limit) : { request, exceeded: () => false, limit }
  }
  let seen = 0
  let over = false
  const counted = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength
      if (seen > limit) {
        over = true
        controller.error(new Error(`request body exceeds ${limit} bytes`))
      }
      else {
        controller.enqueue(chunk)
      }
    },
  }))
  return {
    request: new Request(request, { body: counted, duplex: 'half' } as RequestInit),
    exceeded: () => over,
    limit,
  }
}
