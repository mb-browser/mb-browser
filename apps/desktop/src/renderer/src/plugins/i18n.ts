import type { AppLocale } from '@mb-browser/shared'
import { createDesktopI18n } from '../locales'

type DesktopI18n = ReturnType<typeof createDesktopI18n>

export let desktopI18n: DesktopI18n | null = null

/** 同步 <html lang> 与窗口标题，供读屏、拼写检查和任务栏使用。 */
function applyDocumentLocale(locale: AppLocale, i18n: DesktopI18n): void {
  if (typeof document === 'undefined')
    return
  document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en'
  const t = i18n.global.t as (key: string) => string
  document.title = t('app.windowTitle')
}

export function initDesktopI18n(locale: AppLocale): DesktopI18n {
  desktopI18n = createDesktopI18n(locale)
  applyDocumentLocale(locale, desktopI18n)
  return desktopI18n
}

export function setDesktopLocale(locale: AppLocale): void {
  if (!desktopI18n)
    return
  const globalLocale = desktopI18n.global.locale as { value: AppLocale }
  globalLocale.value = locale
  applyDocumentLocale(locale, desktopI18n)
}

export function getDesktopLocale(): AppLocale {
  const globalLocale = desktopI18n?.global.locale as { value: AppLocale } | undefined
  const value = globalLocale?.value
  return value === 'en' ? 'en' : 'zh'
}

export function getDesktopI18n(): DesktopI18n | null {
  return desktopI18n
}
