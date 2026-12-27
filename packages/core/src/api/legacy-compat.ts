import type { ClientConfig, ClientStorageInfo, StorageUploadMode } from '@mb-browser/shared'

/**
 * 临时兼容：让新 Desktop 能连仍在跑旧代码（≤ 0.2.2，ADR-025 之前）的服务端。
 * 旧服务端的取值：上传方式 `presigned` / `worker_proxy`，客户端配置 `defaultAccount`，
 * `/health` 没有 `product` 字段。
 * 线上服务端切到新代码、旧 Desktop 不再使用后，整个文件连同调用点一起删除。
 */

const LEGACY_UPLOAD_MODES: Record<string, StorageUploadMode> = {
  presigned: 'direct',
  worker_proxy: 'proxy',
}

/** 把旧服务端返回的上传方式换成新取值；新取值原样返回。 */
export function normalizeUploadMode<T extends { mode: unknown }>(response: T): T {
  const legacy = typeof response?.mode === 'string' ? LEGACY_UPLOAD_MODES[response.mode] : undefined
  return legacy ? { ...response, mode: legacy } : response
}

interface LegacyDefaultAccount {
  name?: unknown
  r2Bucket?: unknown
  r2Prefix?: unknown
  useWorkerProxy?: unknown
}

/** 旧服务端的 `defaultAccount` 换算成新的 `storage` 摘要。 */
export function normalizeClientConfig(config: ClientConfig): ClientConfig {
  const raw = config as Partial<ClientConfig> & { defaultAccount?: LegacyDefaultAccount | null }
  if (!raw || raw.storage !== undefined)
    return config
  const legacy = raw.defaultAccount
  const storage: ClientStorageInfo | null = legacy
    ? {
        name: String(legacy.name ?? ''),
        bucket: String(legacy.r2Bucket ?? ''),
        prefix: String(legacy.r2Prefix ?? ''),
        uploadMode: legacy.useWorkerProxy ? 'proxy' : 'direct',
      }
    : null
  return { version: raw.version ?? 0, storage }
}

/** 旧服务端的 `/health` 没有 `product`：按旧响应的形状（status + version + checks）认定。 */
export function isLegacyHealthResponse(body: unknown): boolean {
  const health = body as { product?: unknown, status?: unknown, version?: unknown, checks?: unknown } | null
  return !!health
    && health.product === undefined
    && (health.status === 'healthy' || health.status === 'degraded' || health.status === 'unhealthy')
    && typeof health.version === 'string'
    && typeof health.checks === 'object' && health.checks !== null
}
