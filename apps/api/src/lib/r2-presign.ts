import { AwsClient } from 'aws4fetch'
import { isBrowserDataObjectName, isStorageStateStagingObjectName, isUploadableObjectName } from '@mb-browser/shared'
import type { PresignedObject, BrowserDataObjectName, UploadableObjectName } from '@mb-browser/shared'
import type { CloudflareAccountRow } from './cloudflare-accounts.js'

const PRESIGN_TTL_SECONDS = 3600

const OBJECT_CONTENT_TYPES: Record<BrowserDataObjectName, string> = {
  'storage-state.json': 'application/json',
  'bundle.tar.gz': 'application/gzip',
  'manifest.json': 'application/json',
}

function r2Endpoint(account: CloudflareAccountRow): string {
  if (account.r2_endpoint)
    return account.r2_endpoint.replace(/\/$/, '')
  return `https://${account.account_id}.r2.cloudflarestorage.com`
}

function contentTypeFor(objectName: UploadableObjectName): string {
  if (isBrowserDataObjectName(objectName))
    return OBJECT_CONTENT_TYPES[objectName]
  return isStorageStateStagingObjectName(objectName) ? 'application/json' : 'application/gzip'
}

function objectKey(r2Prefix: string, browserId: string, objectName: UploadableObjectName): string {
  const prefix = r2Prefix.endsWith('/') ? r2Prefix : `${r2Prefix}/`
  return `${prefix}${browserId}/${objectName}`
}

/** browserId 只能是单个路径段；路由层已过 requireBrowserAccess，这里是纵深防御。 */
function assertSafeBrowserId(browserId: string): void {
  if (typeof browserId !== 'string' || browserId === '' || /[/\\?#]/.test(browserId) || browserId.includes('..'))
    throw new Error('Invalid browser id for presign')
}

/**
 * 单个路径段经 URL 解析后的写法；该段会被解析器改写语义（`.` / `..`、`?`、`#`、`\\` 变分隔符）时返回 null。
 * 预期路径必须用解析器自己的编码规则构造——encodeURIComponent 会编码 `@ + : = & $ , ;`，
 * 而 URL.pathname 不会，两边写法不一致时合法的旧前缀会被误判。
 */
function parsedPathSegment(segment: string): string | null {
  // 桶名整体作为一段传入：自带分隔符即越段
  if (segment.includes('/'))
    return null
  const url = new URL(`https://segment.invalid/${segment}`)
  const parsed = url.pathname.slice(1)
  if (url.search !== '' || url.hash !== '' || parsed.includes('/'))
    return null
  // 解析器把 `.` / `..`（含 %2e 写法）折叠掉：折叠后与原段不再对应
  if (segment !== '' && parsed === '')
    return null
  if (/^(?:\.|%2e){1,2}$/i.test(parsed))
    return null
  return parsed
}

/** new URL() 会折叠 `..`、把 `?` 变成查询串：签名前确认最终路径与预期逐段一致。 */
function assertExactPath(url: URL, endpoint: string, bucket: string, key: string): void {
  const base = new URL(endpoint).pathname.replace(/\/$/, '')
  const segments = [bucket, ...key.split('/')].map(parsedPathSegment)
  if (segments.includes(null))
    throw new Error('Presign path mismatch')
  const expected = `${base}/${segments.join('/')}`
  if (url.pathname !== expected || url.search !== '' || url.hash !== '')
    throw new Error('Presign path mismatch')
}

export function browserObjectKey(browserId: string, objectName: BrowserDataObjectName): string {
  return objectKey('browsers/', browserId, objectName)
}

export async function presignObjects(
  account: CloudflareAccountRow,
  browserId: string,
  objectNames: UploadableObjectName[],
  method: 'PUT' | 'GET',
): Promise<Record<string, PresignedObject>> {
  if (!account.access_key_id || !account.secret_access_key)
    throw new Error('Cloudflare account missing R2 credentials')

  const client = new AwsClient({
    accessKeyId: account.access_key_id,
    secretAccessKey: account.secret_access_key,
    service: 's3',
    region: 'auto',
  })

  assertSafeBrowserId(browserId)
  for (const objectName of objectNames) {
    // staging 名只允许 PUT（下载走正式 bundle）
    // 正式 bundle 只由服务端写入，不签发它的 PUT
    const allowed = method === 'PUT'
      ? isUploadableObjectName(objectName) && objectName !== 'bundle.tar.gz'
      : isBrowserDataObjectName(objectName)
    if (!allowed)
      throw new Error('Invalid object name for presign')
  }

  const expiresAt = new Date(Date.now() + PRESIGN_TTL_SECONDS * 1000).toISOString()
  const objects: Record<string, PresignedObject> = {}
  const endpoint = r2Endpoint(account)

  for (const objectName of objectNames) {
    const key = objectKey(account.r2_prefix, browserId, objectName)
    const contentType = contentTypeFor(objectName)
    const url = new URL(`${endpoint}/${account.r2_bucket}/${key}`)
    assertExactPath(url, endpoint, account.r2_bucket, key)
    const signed = await client.sign(url.toString(), {
      method,
      aws: { signQuery: true },
      headers: method === 'PUT' ? { 'Content-Type': contentType } : undefined,
    })
    objects[objectName] = {
      key,
      method,
      url: signed.url,
      expiresAt,
      contentType: method === 'PUT' ? contentType : undefined,
    }
  }

  return objects
}

/**
 * 对任意对象键 presign（ADR-020 扩展包：extensions/<sha>.zip 等全局内容寻址键，
 * 不走 browsers/<id>/ 前缀，故不复用 presignObjects 的 objectName 映射）。
 */
export async function presignKey(
  account: CloudflareAccountRow,
  key: string,
  method: 'PUT' | 'GET',
  contentType?: string,
): Promise<PresignedObject> {
  if (!account.access_key_id || !account.secret_access_key)
    throw new Error('Cloudflare account missing R2 credentials')

  const client = new AwsClient({
    accessKeyId: account.access_key_id,
    secretAccessKey: account.secret_access_key,
    service: 's3',
    region: 'auto',
  })

  const expiresAt = new Date(Date.now() + PRESIGN_TTL_SECONDS * 1000).toISOString()
  const url = new URL(`${r2Endpoint(account)}/${account.r2_bucket}/${key}`)
  const signed = await client.sign(url.toString(), {
    method,
    aws: { signQuery: true },
    headers: method === 'PUT' && contentType ? { 'Content-Type': contentType } : undefined,
  })
  return {
    key,
    method,
    url: signed.url,
    expiresAt,
    contentType: method === 'PUT' ? contentType : undefined,
  }
}
