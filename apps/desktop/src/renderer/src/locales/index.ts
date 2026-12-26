import { createI18n } from 'vue-i18n'
import type { AppLocale } from '@mb-browser/shared'
import en from './en'
import zh from './zh'

export type DesktopLocale = AppLocale

export function createDesktopI18n(locale: DesktopLocale) {
  return createI18n({
    legacy: false,
    locale,
    fallbackLocale: 'en' as const,
    messages: { en, zh },
  })
}

export { en, zh }
