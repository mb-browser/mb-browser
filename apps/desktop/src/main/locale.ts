import { app } from 'electron'
import type { AppLocale } from '@mb-browser/shared'
import { resolveLocale } from '@mb-browser/shared'
import { getSettings } from './settings-store.js'
import { MAIN_MESSAGES } from './locale-messages.js'

const MESSAGES = MAIN_MESSAGES

/** 系统语言（app ready 后可用）；非 zh/en 时按已批准方案回退 zh。 */
function resolveSystemLocale(): AppLocale {
  try {
    return resolveLocale(app.getLocale(), 'zh')
  }
  catch {
    // ready 前调用会抛错；此时退回 zh，ready 后的下一次调用会读到真实系统语言。
    return 'zh'
  }
}

export function getMainLocale(): AppLocale {
  return resolveLocale(getSettings().locale, resolveSystemLocale())
}

export function tMain(key: string, params?: Record<string, string>): string {
  const locale = getMainLocale()
  let text = MESSAGES[locale][key] ?? MESSAGES.en[key] ?? key
  if (params) {
    for (const [name, value] of Object.entries(params))
      text = text.replace(`{${name}}`, value)
  }
  return text
}

/** 把 sync-policy 的 reason 码（可逗号拼接）转成本地化文案；未知码保留原样。 */
export function formatBackupReason(reason: string): string {
  const parts = reason.split(',').map(part => part.trim()).filter(Boolean)
  if (parts.length === 0)
    return reason
  return parts.map((part) => {
    if (part.startsWith('delta_count_')) {
      return tMain('backup.reason.delta_count', { count: part.slice('delta_count_'.length) })
    }
    const key = `backup.reason.${part}`
    const text = tMain(key)
    return text === key ? part : text
  }).join(tMain('backup.reasonSeparator'))
}
