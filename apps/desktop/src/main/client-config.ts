import type { ClientConfig } from '@mb-browser/shared'
import { runtimeHolder } from './runtime-holder.js'
import { isAppShuttingDown } from './shutdown-state.js'

let cachedClientConfig: ClientConfig | null = null

export function getCachedClientConfig(): ClientConfig | null {
  return cachedClientConfig
}

/** 切换服务器后旧配置属于另一个部署，不能再展示。 */
export function clearClientConfigCache(): void {
  cachedClientConfig = null
}

export async function refreshClientConfig(): Promise<ClientConfig | null> {
  if (isAppShuttingDown())
    return cachedClientConfig
  try {
    const { api } = runtimeHolder.get()
    cachedClientConfig = await api.getClientConfig()
    const storage = cachedClientConfig.storage
    console.log(`[desktop] client config loaded (storage: ${storage ? `${storage.name}, ${storage.uploadMode}` : 'none'})`)
    return cachedClientConfig
  }
  catch (err) {
    if (!isAppShuttingDown())
      console.warn('[desktop] failed to load client config', err)
    return null
  }
}
