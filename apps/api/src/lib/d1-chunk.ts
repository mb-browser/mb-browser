/** D1 单语句绑定参数上限为 100；留出余量给 IN 之外的其它参数。 */
export const D1_IN_CHUNK_SIZE = 90

/**
 * `IN (...)` 动态占位符按块执行并合并结果，避免 id 超过 D1 绑定参数上限。
 * `buildStmt` 收到本块的占位符串（`?, ?, ...`）与本块 id，返回已 bind 的语句。
 * 注意：各块独立排序，调用方若依赖全局 ORDER BY 需自行在合并后排序。
 */
export async function chunkedIn<T = Record<string, unknown>>(
  _db: D1Database,
  ids: readonly string[],
  buildStmt: (placeholders: string, chunk: string[]) => D1PreparedStatement,
  size = D1_IN_CHUNK_SIZE,
): Promise<T[]> {
  const out: T[] = []
  for (let i = 0; i < ids.length; i += size) {
    const chunk = ids.slice(i, i + size)
    const placeholders = chunk.map(() => '?').join(', ')
    const { results } = await buildStmt(placeholders, chunk).all<T>()
    out.push(...(results ?? []))
  }
  return out
}
