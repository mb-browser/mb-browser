import { computed, ref } from 'vue'
import type { AppLocale } from '@mb-browser/shared'
import { resolveLocaleFromLanguages } from '@mb-browser/shared'
import { useSettingsStore, type LocaleSource } from '../stores/settings'
import { reportRendererError } from '../renderer-log'

export interface LocaleStateSnapshot {
  locale?: AppLocale
  localeSource?: LocaleSource
}

/** renderer 侧的系统语言：独立于 settings.locale / i18n 当前语言。 */
export function resolveSystemLocale(): AppLocale {
  const languages = typeof navigator !== 'undefined'
    ? navigator.languages ?? (navigator.language ? [navigator.language] : [])
    : []
  return resolveLocaleFromLanguages(languages, 'zh')
}

/**
 * 仅当「本机 zh + 无来源标记 + 系统 en」时提示：
 * 旧版本可能把服务端默认 zh 写进 settings.json，无法与真实选择区分。
 */
export function shouldPromptLegacyLocale(
  settings: LocaleStateSnapshot,
  systemLocale: AppLocale,
): boolean {
  return settings.locale === 'zh'
    && settings.localeSource === undefined
    && systemLocale === 'en'
}

export function useLegacyLocalePrompt() {
  const settings = useSettingsStore()
  const systemLocale = computed(resolveSystemLocale)
  // 读取完本机设置后才判断，避免把「尚未加载」误当成旧默认值。
  const armed = ref(false)
  const settled = ref(false)

  const visible = computed(() =>
    armed.value
    && !settled.value
    && shouldPromptLegacyLocale(
      { locale: settings.locale, localeSource: settings.localeSource },
      systemLocale.value,
    ),
  )

  async function initialize(): Promise<void> {
    try {
      await settings.loadLocaleState()
      armed.value = true
    }
    catch (err) {
      // 读取失败时保持未 armed：不在未知状态下提示，也不能阻断启动链路。
      reportRendererError('settings.locale.fail', err, { setting: 'locale' })
    }
  }

  /** 跟随系统：写入 system 来源，之后服务端旧默认不再覆盖。 */
  async function followSystem(): Promise<AppLocale | null> {
    const next = systemLocale.value
    if (!await settings.applyLocaleChoice(next, 'system'))
      return null
    settled.value = true
    return next
  }

  /** 保持中文：视为用户显式选择，提示不再出现。 */
  async function keepChinese(): Promise<boolean> {
    if (!await settings.applyLocaleChoice('zh', 'user'))
      return false
    settled.value = true
    return true
  }

  return {
    visible,
    systemLocale,
    initialize,
    followSystem,
    keepChinese,
  }
}