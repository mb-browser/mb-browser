import type { ClientConfig } from '@mb-browser/shared'
import { runtimeHolder } from './runtime-holder.js'
import { isAppShuttingDown } from './shutdown-state.js'

let cachedClientConfig: ClientConfig | null = null

export function getCachedClientConfig(): ClientConfig | null {
  return cachedClientConfig
}

export async function refreshClientConfig(): Promise<ClientConfig | null> {
  if (isAppShuttingDown())
    return cachedClientConfig
  try {
    const { api } = runtimeHolder.get()
    cachedClientConfig = await api.getClientConfig()
    const name = cachedClientConfig.defaultAccount?.name ?? 'none'
    console.log(`[desktop] client config loaded (default account: ${name})`)
    return cachedClientConfig
  }
  catch (err) {
    if (!isAppShuttingDown())
      console.warn('[desktop] failed to load client config', err)
    return null
  }
}
