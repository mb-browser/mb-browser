import { createApiClient, type ApiClient } from '../api/client.js'
import { createSessionRefreshController, type SessionRefreshController } from '../auth/session-refresh.js'
import { createSyncClient, type SyncClient } from '../sync/client.js'
import type { AppSettings, SettingsStore } from '../settings/types.js'

export interface MbRuntime {
  api: ApiClient
  sync: SyncClient
  settings: AppSettings
}

export interface CreateMbRuntimeOptions {
  settingsStore?: SettingsStore
  audience?: 'admin' | 'client'
}

export function createMbRuntime(
  settings: AppSettings,
  options?: CreateMbRuntimeOptions,
): MbRuntime {
  const sessionRefresh = options?.settingsStore
    ? createSessionRefreshFromStore(options.settingsStore, options.audience)
    : undefined

  const api = createApiClient({
    baseUrl: settings.apiBaseUrl,
    token: settings.accessToken || undefined,
    sessionRefresh,
  })
  const sync = createSyncClient({ api })
  return { api, sync, settings }
}

function createSessionRefreshFromStore(
  settingsStore: SettingsStore,
  audience: 'admin' | 'client' = 'client',
): SessionRefreshController {
  return createSessionRefreshController({
    getSession: () => settingsStore.get(),
    reloadSession: settingsStore.reload ? () => settingsStore.reload!() : undefined,
    updateSession: (tokens) => {
      settingsStore.update(tokens)
    },
    clearSession: (failedRefreshToken) => {
      if (settingsStore.clearSession) {
        settingsStore.clearSession(failedRefreshToken)
        return
      }
      // 比较后清除——持久化的 refresh token 已不是失败的那个（用户刚重新登录）就不动
      if (failedRefreshToken !== undefined && settingsStore.get().refreshToken !== failedRefreshToken)
        return
      // 保留 username 便于登录页预填；诊断上传同意只对当前用户有效，随会话一起清除。
      settingsStore.update({
        accessToken: undefined,
        refreshToken: undefined,
        accessTokenExpiresAt: undefined,
        diagnosticsUpload: false,
      })
    },
    audience,
  })
}

export class MbRuntimeHolder {
  private runtime: MbRuntime | null = null
  private sessionRefresh?: SessionRefreshController

  constructor(
    private getSettings: () => AppSettings,
    private settingsStore?: SettingsStore,
    private audience: 'admin' | 'client' = 'client',
  ) {
    if (settingsStore)
      this.sessionRefresh = createSessionRefreshFromStore(settingsStore, audience)
  }

  get(): MbRuntime {
    const settings = this.getSettings()
    if (!this.runtime) {
      this.runtime = createMbRuntime(settings, {
        settingsStore: this.settingsStore,
        audience: this.audience,
      })
      return this.runtime
    }
    this.runtime.api.setBaseUrl(settings.apiBaseUrl)
    this.runtime.api.setToken(settings.accessToken || undefined)
    this.runtime.settings = settings
    return this.runtime
  }

  reset(): void {
    this.runtime = null
  }
}
