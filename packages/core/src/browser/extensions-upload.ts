import type { BrowserExtensionSummary } from '@mb-browser/shared'
import type { ApiClient } from '../api/client.js'
import { uploadToPresignedUrl } from '../sync/presigned-transfer.js'

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

export interface UploadExtensionInput {
  api: ApiClient
  browserId: string
  /** 用户原始扩展包（zip）字节。服务端负责 MV3 校验与 key 注入（ADR-020 §2）。 */
  bytes: Uint8Array
}

/** staging 上传 + commit，返回登记摘要。 */
export async function uploadBrowserExtensionPackage(
  input: UploadExtensionInput,
): Promise<BrowserExtensionSummary> {
  const { api, browserId, bytes } = input
  if (bytes.byteLength === 0)
    throw new Error('extension package is empty')

  const originalSha256 = await sha256Hex(bytes)
  const creds = await api.requestExtensionUploadCredentials(browserId, originalSha256, bytes.byteLength)

  if (creds.mode === 'direct') {
    if (!creds.staging?.url)
      throw new Error('missing presigned staging URL')
    await uploadToPresignedUrl(creds.staging.url, bytes, creds.staging.contentType ?? 'application/zip')
  }
  else {
    await api.uploadExtensionStaging(browserId, originalSha256, bytes)
  }

  const { extension } = await api.commitBrowserExtension(browserId, originalSha256)
  return extension
}
