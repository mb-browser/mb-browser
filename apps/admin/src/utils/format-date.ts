/** 界面语言 -> Intl locale；未知语言按中文处理。 */
function toIntlLocale(locale: string): string {
  return locale === "en" ? "en-US" : "zh-CN";
}

/**
 * 按当前界面语言格式化时间（medium 日期 + short 时间）。
 * 空值回退 fallback；无法解析的值原样返回，避免隐藏原始技术信息。
 */
export function formatDate(
  value: string | number | Date | null | undefined,
  locale: string,
  fallback = ""
): string {
  if (value == null) return fallback;
  if (typeof value === "string" && value === "") return fallback;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return typeof value === "string" ? value : fallback;
  }
  return new Intl.DateTimeFormat(toIntlLocale(locale), {
    dateStyle: "medium",
    timeStyle: "short"
  }).format(date);
}
