/**
 * ADR-025：SQL 里不用 `datetime('now')`（SQLite 专有），时间由应用生成后绑定。
 * 这些列历史上由 `datetime('now')` 写入，格式为 UTC `YYYY-MM-DD HH:MM:SS`；
 * 沿用同一格式，新旧数据的文本比较与排序结果不变。
 */
export function sqlDateTime(ms: number = Date.now()): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19)
}

/** 解析 `YYYY-MM-DD HH:MM:SS`（UTC）；也接受 ISO。无法解析返回 NaN。 */
export function parseSqlDateTime(value: string): number {
  const iso = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`
  return Date.parse(iso)
}
