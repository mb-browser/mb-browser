import {
  createFileSettingsStoreSync,
  createPinnedApiBaseUrlStore,
  defaultSettingsPath,
  type AppSettings,
  type SettingsStore,
} from '@mb-browser/core'
import { resolveBuiltInApiBaseUrl } from '../shared/api-base-url.js'

function resolveSettingsPath(): string {
  const override = process.env.MB_BROWSER_SETTINGS_PATH?.trim()
  return override || defaultSettingsPath()
}

/**
 * apiBaseUrl 固定为构建期地址（登录页与设置中不可改）。
 * settings.json 与 CLI 共用，Desktop 既不读也不写其中的 apiBaseUrl。
 */
const desktopSettingsStore: SettingsStore = createPinnedApiBaseUrlStore(
  createFileSettingsStoreSync(resolveSettingsPath()),
  resolveBuiltInApiBaseUrl,
)

export { desktopSettingsStore }

export function getSettings(): AppSettings {
  return desktopSettingsStore.get()
}

export function updateSettings(partial: Partial<AppSettings>): AppSettings {
  return desktopSettingsStore.update(partial)
}
