import {
  createDesktopSettingsStore,
  createFileSettingsStoreSync,
  defaultSettingsPath,
  type AppSettings,
  type DesktopSettingsStore,
} from '@mb-browser/core'
import { resolveBuiltInApiBaseUrl } from '../shared/api-base-url.js'

function resolveSettingsPath(): string {
  const override = process.env.MB_BROWSER_SETTINGS_PATH?.trim()
  return override || defaultSettingsPath()
}

/**
 * ADR-025 §7：apiBaseUrl = 用户选择的自建服务器，缺省为构建期地址。
 * settings.json 与 CLI 共用，Desktop 既不读也不写其中 CLI 的 apiBaseUrl；
 * 令牌绑定签发它的服务器，切换服务器只走 switchServer（同时清空会话）。
 */
const desktopSettingsStore: DesktopSettingsStore = createDesktopSettingsStore(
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
