import { fetchWithRetry } from '../net/retry.js'

function toBody(body: ArrayBuffer | Uint8Array | string | Blob): BodyInit {
  if (typeof body === 'string' || body instanceof Blob || body instanceof ArrayBuffer)
    return body
  const copy = new Uint8Array(body.byteLength)
  copy.set(body)
  return new Blob([copy])
}

export async function uploadToPresignedUrl(
  url: string,
  body: ArrayBuffer | Uint8Array | string | Blob,
  contentType: string,
  options?: { signal?: AbortSignal },
): Promise<void> {
  // PUT 覆盖同一对象，重复执行无害；日志标识不含预签名 URL（带签名）
  const res = await fetchWithRetry(url, {
    method: 'PUT',
    headers: { 'Content-Type': contentType },
    body: toBody(body),
  }, { retry: true, target: 'storage:presigned-upload', signal: options?.signal })
  if (!res.ok)
    throw new Error(`R2 direct upload failed: ${res.status} ${res.statusText}`)
}

/** 预签名下载 404：对象明确不存在（与网络 / 5xx 失败区分）。 */
export class R2ObjectNotFoundError extends Error {
  constructor() {
    super('R2 object not found')
    this.name = 'R2ObjectNotFoundError'
  }
}

export async function downloadFromPresignedUrl(url: string): Promise<ArrayBuffer> {
  const res = await fetchWithRetry(url, undefined, { retry: true, target: 'storage:presigned-download' })
  if (res.status === 404)
    throw new R2ObjectNotFoundError()
  if (!res.ok)
    throw new Error(`R2 direct download failed: ${res.status} ${res.statusText}`)
  return res.arrayBuffer()
}
