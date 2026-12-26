import type { AppLocale, ResolvedUserPreferences, UserPreferences } from '@mb-browser/shared'
import {
  DEFAULT_USER_PREFERENCES,
  withPreferenceDefaults,
} from '@mb-browser/shared'
import { useTheme, type ThemeMode } from './useTheme'
import { applyPrimaryColor } from '../utils/color'
import { setDesktopLocale } from '../plugins/i18n'
import { useSettingsStore } from '../stores/settings'

const PRIMARY_STORAGE_KEY = 'mb-browser-primary-color'

export const PRIMARY_COLOR_PRESETS = [
  '#0077E6',
  '#409EFF',
  '#722ED1',
  '#13C2C2',
  '#52C41A',
  '#FA541C',
  '#EB2F96',
] as const

/** 同 useTheme：走 window.localStorage，避开 Node 26 那个返回 undefined 的全局 getter */
function localStore(): Storage | null {
  return typeof window === 'undefined' ? null : window.localStorage
}

function readLocalPrimary(): string {
  const store = localStore()
  if (!store)
    return DEFAULT_USER_PREFERENCES.primaryColor
  return store.getItem(PRIMARY_STORAGE_KEY) || DEFAULT_USER_PREFERENCES.primaryColor
}

function writeLocalPrimary(hex: string): void {
  const store = localStore()
  if (!store)
    return
  store.setItem(PRIMARY_STORAGE_KEY, hex)
}

/** 把偏好应用到 DOM / i18n；可选通过 useTheme 把主题写入 localStorage。 */
export function applyUserPreferences(prefs: UserPreferences): void {
  const resolved = withPreferenceDefaults(prefs)
  const { setTheme } = useTheme()
  setTheme(resolved.themeMode as ThemeMode)
  applyPrimaryColor(resolved.primaryColor)
  writeLocalPrimary(resolved.primaryColor)
  // locale 未显式设置时不覆盖当前（系统/本机）语言。
  if (resolved.locale)
    setDesktopLocale(resolved.locale)
}

/** 启动时：仅本机主题色（亮暗已由 useTheme 读） */
export function hydrateLocalAppearance(): void {
  applyPrimaryColor(readLocalPrimary())
}

/**
 * 登录后：服务端优先；若服务端仍是默认且本机有显式主题，则回写本机。
 * localeSource === 'system' 表示本机明确选择跟随系统，服务端 locale 不得覆盖。
 */
export async function syncPreferencesAfterLogin(): Promise<ResolvedUserPreferences | null> {
  if (!window.mbBrowser?.getUserPreferences)
    return null
  try {
    const settingsStore = useSettingsStore()
    // 启动早期可能尚未 load；这里补齐 localeSource，避免误判旧默认值。
    if (settingsStore.localeSource === undefined) {
      try {
        await settingsStore.loadLocaleState()
      }
      catch {
        // 语言读取失败按「来源未知」继续，不能因此跳过主题/主题色同步。
      }
    }
    // 记录同步开始时的语言选择，用于识别等待期间用户新做的显式选择。
    const startLocale: AppLocale = settingsStore.locale
    const startSource = settingsStore.localeSource

    const { preferences } = await window.mbBrowser.getUserPreferences()
    const server = withPreferenceDefaults(preferences)
    const { themeMode } = useTheme()
    const localTheme = themeMode.value
    const localPrimary = readLocalPrimary()

    // 等待服务端响应期间，用户可能通过迁移提示/设置页选择了语言：以最新状态为准。
    const localLocale: AppLocale = settingsStore.locale
    const followsSystem = settingsStore.localeSource === 'system'

    const patch: UserPreferences = {}
    // 服务端未设过（仍是默认 auto）且本机已显式选过 light/dark → 上传本机
    if (server.themeMode === 'auto' && (localTheme === 'light' || localTheme === 'dark'))
      patch.themeMode = localTheme
    if (
      server.primaryColor === DEFAULT_USER_PREFERENCES.primaryColor
      && localPrimary !== DEFAULT_USER_PREFERENCES.primaryColor
    ) {
      patch.primaryColor = localPrimary
    }
    // 跟随系统是显式选择：把服务端旧默认（如 zh）改成本机系统语言。
    if (followsSystem && server.locale && server.locale !== localLocale)
      patch.locale = localLocale

    let finalPrefs = server
    if (Object.keys(patch).length > 0 && window.mbBrowser.patchUserPreferences) {
      const res = await window.mbBrowser.patchUserPreferences(patch)
      finalPrefs = withPreferenceDefaults(res.preferences)
    }

    // 应用前再确认一次：patch 往返期间也可能发生显式选择。
    const choiceChangedDuringSync =
      settingsStore.locale !== startLocale || settingsStore.localeSource !== startSource
    // 无论服务端返回什么，system 来源或同步期间的新选择都以本机为准。
    if (followsSystem || choiceChangedDuringSync)
      finalPrefs = { ...finalPrefs, locale: settingsStore.locale }

    applyUserPreferences(finalPrefs)
    // 同步期间用户已显式选择并自行落盘，这里跳过写入，避免用旧值覆盖。
    if (window.mbBrowser.updateSettings && finalPrefs.locale && !choiceChangedDuringSync)
      await window.mbBrowser.updateSettings({ locale: finalPrefs.locale as AppLocale })
    return finalPrefs
  }
  catch {
    return null
  }
}

export async function patchUserPreferencesRemote(
  patch: UserPreferences,
  options?: { applyLocal?: boolean },
): Promise<ResolvedUserPreferences | null> {
  const applyLocal = options?.applyLocal !== false
  if (applyLocal)
    applyUserPreferences(patch)
  if (!window.mbBrowser?.patchUserPreferences)
    return withPreferenceDefaults(patch)
  try {
    const res = await window.mbBrowser.patchUserPreferences(patch)
    const prefs = withPreferenceDefaults(res.preferences)
    // 仅在需要应用本地时写回；主题按钮动画期间应 applyLocal:false，避免抢先改 DOM
    if (applyLocal)
      applyUserPreferences(prefs)
    else if (patch.locale && prefs.locale)
      setDesktopLocale(prefs.locale)
    if (patch.locale && window.mbBrowser.updateSettings)
      await window.mbBrowser.updateSettings({ locale: patch.locale })
    return prefs
  }
  catch {
    return null
  }
}
