import { getDesktopLocale } from '../plugins/i18n'

/**
 * 用应用当前语言（而非系统默认）格式化日期时间。
 * 无效输入原样返回，避免 UI 出现 Invalid Date。
 */
export function formatDateTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime()))
    return iso
  return new Intl.DateTimeFormat(getDesktopLocale(), {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date)
}
