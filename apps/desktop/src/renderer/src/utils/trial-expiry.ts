/** 试用到期临近提示阈值：剩余不足 2 天高亮。 */
export const TRIAL_EXPIRY_WARN_MS = 2 * 24 * 60 * 60 * 1000

export interface TrialExpiryView {
  /** 本地时区 YYYY-MM-DD */
  date: string
  /** 已到期或剩余不足阈值 */
  soon: boolean
}

/** 把 ISO 到期时间转成菜单展示用的本地日期；无效输入返回 null（不显示）。 */
export function describeTrialExpiry(iso: string | null | undefined, now = Date.now()): TrialExpiryView | null {
  if (!iso)
    return null
  const date = new Date(iso)
  const time = date.getTime()
  if (Number.isNaN(time))
    return null
  const pad = (n: number) => String(n).padStart(2, '0')
  return {
    date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    soon: time - now < TRIAL_EXPIRY_WARN_MS,
  }
}
