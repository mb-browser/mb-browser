/** 支持按 rowid 键集分页的假 D1。 */
export function pagedDb(rowsByTable: Record<string, Array<Record<string, unknown>>>): D1Database {
  return {
    prepare: (sql: string) => {
      const m = sql.match(/FROM (\w+) WHERE rowid > \? ORDER BY rowid LIMIT \?/)
      if (m) {
        return {
          bind: (after: number, limit: number) => ({
            all: async () => {
              const rows = (rowsByTable[m[1]!] ?? []).map((row, i) => ({ __mb_rowid: i + 1, ...row }))
              return { results: rows.filter(r => r.__mb_rowid > after).slice(0, limit) }
            },
          }),
        }
      }
      return { bind: () => ({ run: async () => ({ success: true }), first: async () => null }) }
    },
  } as unknown as D1Database
}
