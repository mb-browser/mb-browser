import type { AppSettings, SettingsStore } from './types.js'

/**
 * Desktop 的 API 地址在构建期决定，而 settings.json 与 CLI 共用。
 * 这层包装让 Desktop 既不读文件里的 `apiBaseUrl`（CLI 改它不会把 Desktop 的请求与 refresh token 带去别处），
 * 也不写它（Desktop 启动不会覆盖 CLI 的配置）。
 */
export function createPinnedApiBaseUrlStore(
  inner: SettingsStore,
  resolveApiBaseUrl: () => string,
): SettingsStore {
  const pin = (settings: AppSettings): AppSettings => ({ ...settings, apiBaseUrl: resolveApiBaseUrl() })
  return {
    get: () => pin(inner.get()),
    reload: inner.reload ? () => pin(inner.reload!()) : undefined,
    update(partial) {
      const { apiBaseUrl: _ignored, ...rest } = partial
      return pin(Object.keys(rest).length > 0 ? inner.update(rest) : inner.get())
    },
    clearSession: inner.clearSession ? failedRefreshToken => inner.clearSession!(failedRefreshToken) : undefined,
  }
}
