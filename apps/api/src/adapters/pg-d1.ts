/**
 * ADR-025：PostgreSQL 上的 D1 形状适配。业务代码只用 D1 的 `prepare/bind/first/all/run/raw/batch/exec`，
 * 这里把它们翻译到任意 PostgreSQL 执行器上（生产用 node-postgres 连接池，测试用 PGlite），本文件不依赖运行时。
 *
 * 与 SQLite / D1 对齐的约定：
 * - 占位符：`?` 与 `?N` 改写为 `$N`（规则同 SQLite：裸 `?` 取「已出现的最大编号 + 1」），
 *   跳过字符串、带引号的标识符和注释；
 * - 参数类型：PostgreSQL 推断不出 `$1 + $2`、`CASE WHEN $1 <= 1` 这类参数的类型。按 JS 值补上：
 *   整数 → `::bigint`，小数 → `::float8`，字节 → `::bytea`；字符串与 null 不标，由上下文推断。
 *   整数写进 TEXT 列是允许的赋值转换；拿 TEXT 列与整数参数比较会报错——那本来就是要修的类型错误；
 * - 绑定值：undefined 报错（与 D1 相同），boolean 转 0/1；
 * - 结果：执行器必须把 int8 / numeric 解析为 number、bool 解析为 0/1（见 PG_RESULT_PARSERS），
 *   这样同一条查询在两种库上返回完全相同的 JS 值；
 * - `meta.changes`：INSERT / UPDATE / DELETE 取 rowCount，其余为 0；
 * - `batch`：整体包在一个事务里，任一条失败全部回滚。
 */

export interface PgQueryResult {
  rows: Record<string, unknown>[]
  /** node-postgres / PGlite 都有：命令标签里的行数。 */
  rowCount?: number | null
  /** 命令标签：INSERT / UPDATE / DELETE / SELECT …（node-postgres 与 PGlite 都提供）。 */
  command?: string
}

export interface PgQueryable {
  query: (sql: string, params: unknown[]) => Promise<PgQueryResult>
}

export interface PgSession extends PgQueryable {
  /** 多语句、无参数（迁移用）。 */
  exec: (sql: string) => Promise<void>
}

export interface PgExecutor extends PgSession {
  /** 在同一连接上执行一个事务；fn 抛错则回滚。 */
  transaction: <T>(fn: (tx: PgSession) => Promise<T>) => Promise<T>
}

/** PostgreSQL 类型 OID → 文本解析器。执行器需要按此配置，结果才与 SQLite 一致。 */
export const PG_RESULT_PARSERS: Readonly<Record<number, (value: string) => unknown>> = {
  // int8：COUNT(*) / BIGINT 列
  20: value => Number(value),
  // int2 / int4
  21: value => Number(value),
  23: value => Number(value),
  // numeric：SUM / AVG
  1700: value => Number(value),
  // float4 / float8
  700: value => Number(value),
  701: value => Number(value),
  // bool：比较表达式的结果。SQLite 返回 0/1，这里保持一致
  16: value => (value === 't' || value === 'true' ? 1 : 0),
}

interface SqlSegment {
  /** true：SQL 代码；false：字符串、带引号标识符或注释，原样保留。 */
  code: boolean
  text: string
}

/** 切分出代码段与非代码段（'…' 含 '' 转义、"…"、-- 行注释、/* *\/ 块注释）。 */
function splitSql(sql: string): SqlSegment[] {
  const segments: SqlSegment[] = []
  let code = ''
  let i = 0
  const flush = () => {
    if (code)
      segments.push({ code: true, text: code })
    code = ''
  }
  while (i < sql.length) {
    const ch = sql[i]!
    const next = sql[i + 1]
    let j = -1
    if (ch === '\'' || ch === '"') {
      j = i + 1
      while (j < sql.length) {
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) {
            j += 2
            continue
          }
          break
        }
        j++
      }
      j = Math.min(j + 1, sql.length)
    }
    else if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i)
      j = end < 0 ? sql.length : end
    }
    else if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2)
      j = end < 0 ? sql.length : end + 2
    }
    if (j >= 0) {
      flush()
      segments.push({ code: false, text: sql.slice(i, j) })
      i = j
      continue
    }
    code += ch
    i++
  }
  flush()
  return segments
}

const IDENT = /[A-Za-z_]\w*/y

/** 大小写混写的别名（`AS failCount`）。schema 全是小写 snake_case，混写的标识符只可能是别名。 */
function mixedCaseAliases(segments: SqlSegment[]): Set<string> {
  const aliases = new Set<string>()
  for (const seg of segments) {
    if (!seg.code)
      continue
    for (const m of seg.text.matchAll(/\bAS\s+([A-Za-z_]\w*)/gi)) {
      const name = m[1]!
      if (/[a-z]/.test(name) && /[A-Z]/.test(name))
        aliases.add(name)
    }
  }
  return aliases
}

/**
 * SQLite / D1 写法 → PostgreSQL：
 * - `?` / `?N` → `$N`（castFor 给出类型标注）；
 * - 大小写混写的别名及其引用加双引号：PostgreSQL 会把未加引号的标识符折成小写，
 *   `AS failCount` 返回的键就成了 `failcount`；SQLite 保留原样。两种库都接受双引号标识符。
 * 字符串、带引号的标识符和注释原样保留。
 */
export function rewritePlaceholders(sql: string, castFor: (index: number) => string = () => ''): string {
  const segments = splitSql(sql)
  const aliases = mixedCaseAliases(segments)
  let maxIndex = 0
  let out = ''
  for (const seg of segments) {
    if (!seg.code) {
      out += seg.text
      continue
    }
    const text = seg.text
    let i = 0
    while (i < text.length) {
      const ch = text[i]!
      if (ch === '?') {
        let j = i + 1
        while (j < text.length && text[j]! >= '0' && text[j]! <= '9')
          j++
        const index = j > i + 1 ? Number(text.slice(i + 1, j)) : maxIndex + 1
        maxIndex = Math.max(maxIndex, index)
        out += `$${index}${castFor(index)}`
        i = j
        continue
      }
      const prev = i > 0 ? text[i - 1]! : ''
      if (/[A-Z_]/i.test(ch) && !/[\w$.]/.test(prev)) {
        IDENT.lastIndex = i
        const name = IDENT.exec(text)![0]
        out += aliases.has(name) ? `"${name}"` : name
        i += name.length
        continue
      }
      out += ch
      i++
    }
  }
  return out
}

function normalize(value: unknown): unknown {
  if (value === undefined)
    throw new Error('D1_TYPE_ERROR: Type \'undefined\' not supported for value \'undefined\'')
  if (typeof value === 'boolean')
    return value ? 1 : 0
  if (value instanceof ArrayBuffer)
    return new Uint8Array(value)
  return value
}

const WRITE_COMMANDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE'])

function changesOf(result: PgQueryResult): number {
  return result.command && WRITE_COMMANDS.has(result.command.toUpperCase()) ? Number(result.rowCount ?? 0) : 0
}

function d1Result(result: PgQueryResult) {
  const changes = changesOf(result)
  return {
    results: result.rows,
    success: true as const,
    meta: { changes, last_row_id: 0, duration: 0, rows_read: result.rows.length, rows_written: changes, changed_db: changes > 0, size_after: 0 },
  }
}

interface PgStatement {
  readonly sql: string
  readonly params: unknown[]
  bind: (...values: unknown[]) => PgStatement
  first: <T = Record<string, unknown>>(column?: string) => Promise<T | null>
  all: () => Promise<ReturnType<typeof d1Result>>
  run: () => Promise<ReturnType<typeof d1Result>>
  raw: (options?: { columnNames?: boolean }) => Promise<unknown[][]>
}

export interface PgD1 extends D1Database {
  readonly executor: PgExecutor
}

/**
 * 约束错误改写成 D1 / SQLite 的文本（业务代码按 `UNIQUE constraint failed` 等识别冲突），原错误放进 cause。
 * SQLSTATE：23505 唯一、23503 外键、23502 非空、23514 CHECK。
 */
const CONSTRAINT_MESSAGES: Record<string, string> = {
  23505: 'UNIQUE constraint failed',
  23503: 'FOREIGN KEY constraint failed',
  23502: 'NOT NULL constraint failed',
  23514: 'CHECK constraint failed',
}

export function translatePgError(err: unknown): unknown {
  const code = (err as { code?: unknown } | null)?.code
  const prefix = typeof code === 'string' ? CONSTRAINT_MESSAGES[code] : undefined
  if (!prefix)
    return err
  const e = err as { message?: string, table?: string, constraint?: string, column?: string }
  const detail = [e.table, e.column ?? e.constraint].filter(Boolean).join('.')
  return new Error(`${prefix}${detail ? `: ${detail}` : ''} (${e.message ?? 'postgres error'})`, { cause: err })
}

/** 按绑定值决定占位符后的类型标注（见文件头）。 */
export function castForValue(value: unknown): string {
  if (typeof value === 'number')
    return Number.isInteger(value) ? '::bigint' : '::float8'
  if (typeof value === 'bigint')
    return '::bigint'
  if (value instanceof Uint8Array)
    return '::bytea'
  return ''
}

/** 改写占位符并标注参数类型；返回 PostgreSQL 可执行的 SQL 与归一化后的参数。 */
export function toPgQuery(sql: string, params: unknown[]): { sql: string, params: unknown[] } {
  const values = params.map(normalize)
  return { sql: rewritePlaceholders(sql, index => castForValue(values[index - 1])), params: values }
}

export function openPgD1(executor: PgExecutor): PgD1 {
  const run = async (target: PgQueryable, sql: string, params: unknown[]) => {
    try {
      const q = toPgQuery(sql, params)
      return await target.query(q.sql, q.params)
    }
    catch (err) {
      throw translatePgError(err)
    }
  }

  function statement(sql: string, params: unknown[] = []): PgStatement {
    return {
      sql,
      params,
      bind: (...values) => statement(sql, values),
      async first<T>(column?: string) {
        const row = (await run(executor, sql, params)).rows[0]
        if (!row)
          return null
        return (column ? (row[column] ?? null) : row) as T | null
      },
      all: async () => d1Result(await run(executor, sql, params)),
      run: async () => d1Result(await run(executor, sql, params)),
      async raw(options) {
        const { rows } = await run(executor, sql, params)
        const values = rows.map(row => Object.values(row))
        if (options?.columnNames)
          return [rows[0] ? Object.keys(rows[0]) : [], ...values]
        return values
      },
    }
  }

  const d1 = {
    executor,
    prepare: (sql: string) => statement(sql),
    async batch(statements: PgStatement[]) {
      try {
        return await executor.transaction(async (tx) => {
          const out: Array<ReturnType<typeof d1Result>> = []
          for (const s of statements)
            out.push(d1Result(await run(tx, s.sql, s.params)))
          return out
        })
      }
      catch (err) {
        throw translatePgError(err)
      }
    },
    async exec(sql: string) {
      await executor.exec(sql)
      return { count: 0, duration: 0 }
    },
    withSession() {
      return d1
    },
    async dump() {
      throw new Error('dump() is not supported on PostgreSQL')
    },
  }
  return d1 as unknown as PgD1
}
