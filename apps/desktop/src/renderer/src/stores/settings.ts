import { ref } from 'vue'
import { defineStore } from 'pinia'
import type { AppLocale } from '@mb-browser/shared'
import { resolveLocale } from '@mb-browser/shared'
import type { ClientConfig, RuntimeEnvironmentStatus } from '@mb-browser/shared'
import { getDesktopLocale, setDesktopLocale } from '../plugins/i18n'
import { reportRendererError } from '../renderer-log'

/** 与 core AppSettings.localeSource 保持一致；renderer 不直接依赖 core。 */
export type LocaleSource = 'user' | 'system'

export const useSettingsStore = defineStore('settings', () => {
  const apiBaseUrl = ref('http://127.0.0.1:8787')
  const machineId = ref('')
  // 初始值取当前（系统/已加载）语言，避免未设置偏好时被固定成 zh
  const locale = ref<AppLocale>(getDesktopLocale())
  /** undefined = 旧版本默认值或从未选择（一次迁移提示的依据）。 */
  const localeSource = ref<LocaleSource | undefined>()
  const launchAtLogin = ref(false)
  const diagnosticsUpload = ref(false)
  const clientConfig = ref<ClientConfig | null>(null)
  const clientConfigLoading = ref(false)
  const clientConfigError = ref<string | null>(null)

  const runtimeStatus = ref<RuntimeEnvironmentStatus | null>(null)
  const runtimeStatusLoading = ref(false)
  const runtimeStatusError = ref<string | null>(null)

  /** 本机代理内核 / 浏览器内核检测；首次校验会对大文件算 sha256，可能需要几秒。 */
  async function loadRuntimeStatus(): Promise<void> {
    if (!window.mbBrowser?.getRuntimeStatus || runtimeStatusLoading.value)
      return
    runtimeStatusLoading.value = true
    runtimeStatusError.value = null
    try {
      const result = await window.mbBrowser.getRuntimeStatus()
      if (result.ok)
        runtimeStatus.value = result.data
      else
        runtimeStatusError.value = result.error.message
    }
    catch (e) {
      runtimeStatusError.value = e instanceof Error ? e.message : String(e)
    }
    finally {
      runtimeStatusLoading.value = false
    }
  }

  async function loadClientConfig() {
    if (!window.mbBrowser)
      return
    clientConfigLoading.value = true
    clientConfigError.value = null
    try {
      clientConfig.value = await window.mbBrowser.refreshClientConfig()
    }
    catch (e) {
      clientConfigError.value = e instanceof Error ? e.message : String(e)
      clientConfig.value = await window.mbBrowser.getClientConfig()
    }
    finally {
      clientConfigLoading.value = false
    }
  }

  /** 只读取语言与来源，供启动时的迁移提示判断（不拉取 clientConfig）。 */
  async function loadLocaleState(): Promise<void> {
    if (!window.mbBrowser)
      return
    const settings = await window.mbBrowser.getSettings()
    locale.value = resolveLocale(settings.locale, locale.value)
    localeSource.value = settings.localeSource
  }

  async function load() {
    if (!window.mbBrowser)
      return
    const settings = await window.mbBrowser.getSettings()
    apiBaseUrl.value = settings.apiBaseUrl
    machineId.value = settings.machineId
    locale.value = resolveLocale(settings.locale, locale.value)
    localeSource.value = settings.localeSource
    launchAtLogin.value = settings.launchAtLogin === true
    diagnosticsUpload.value = settings.diagnosticsUpload === true
    setDesktopLocale(locale.value)
    clientConfig.value = await window.mbBrowser.getClientConfig()
    if (!clientConfig.value)
      await loadClientConfig()
  }

  /**
   * 应用并持久化一次显式语言选择（用户主动切换或迁移提示的结果）。
   * @returns 是否已持久化成功；失败时本地状态已回滚。
   */
  async function applyLocaleChoice(next: AppLocale, source: LocaleSource): Promise<boolean> {
    const previousLocale = locale.value
    const previousSource = localeSource.value
    locale.value = next
    localeSource.value = source
    setDesktopLocale(next)
    if (!window.mbBrowser)
      return true
    try {
      const settings = await window.mbBrowser.updateSettings({ locale: next, localeSource: source })
      locale.value = resolveLocale(settings.locale, next)
      localeSource.value = settings.localeSource
      setDesktopLocale(locale.value)
      return true
    }
    catch (err) {
      // 持久化失败时回滚乐观更新，避免调用方（如一次性迁移提示）误当成已保存。
      locale.value = previousLocale
      localeSource.value = previousSource
      setDesktopLocale(previousLocale)
      reportRendererError('settings.update.fail', err, { setting: 'locale' })
      return false
    }
  }

  /** 用户主动切换语言：始终标记为 user，避免被当成旧默认值。 */
  async function setLocale(next: AppLocale): Promise<boolean> {
    return applyLocaleChoice(next, 'user')
  }

  async function setLaunchAtLogin(next: boolean) {
    launchAtLogin.value = next
    if (!window.mbBrowser)
      return
    const settings = await window.mbBrowser.updateSettings({ launchAtLogin: next })
    launchAtLogin.value = settings.launchAtLogin === true
  }

  async function setDiagnosticsUpload(next: boolean) {
    const previous = diagnosticsUpload.value
    diagnosticsUpload.value = next
    if (!window.mbBrowser)
      return
    try {
      const settings = await window.mbBrowser.updateSettings({ diagnosticsUpload: next })
      diagnosticsUpload.value = settings.diagnosticsUpload === true
    }
    catch (err) {
      diagnosticsUpload.value = previous
      reportRendererError('settings.update.fail', err, { setting: 'diagnosticsUpload' })
    }
  }

  return {
    apiBaseUrl,
    machineId,
    locale,
    localeSource,
    launchAtLogin,
    diagnosticsUpload,
    clientConfig,
    clientConfigLoading,
    clientConfigError,
    load,
    loadLocaleState,
    applyLocaleChoice,
    setLocale,
    setLaunchAtLogin,
    setDiagnosticsUpload,
    loadClientConfig,
    runtimeStatus,
    runtimeStatusLoading,
    runtimeStatusError,
    loadRuntimeStatus,
  }
})
