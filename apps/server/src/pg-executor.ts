import pg from 'pg'
import { PG_RESULT_PARSERS, type PgExecutor, type PgSession } from '@mb-browser/api/pg-kit'

/**
 * ADR-025：node-postgres 连接池 → PgExecutor（API 侧 openPgD1 的输入）。
 * 类型解析按 PG_RESULT_PARSERS 配在本池上（不改 pg 的全局默认），结果形状与 SQLite 一致：
 * BIGINT / NUMERIC → number，bool → 0/1。
 */
export interface PgPoolExecutor extends PgExecutor {
  end: () => Promise<void>
}

const types = {
  getTypeParser: (oid: number, format?: 'text' | 'binary') => {
    const parser = PG_RESULT_PARSERS[oid]
    if (parser && (format === undefined || format === 'text'))
      return parser
    return pg.types.getTypeParser(oid, format ?? 'text')
  },
}

function sessionOf(client: Pick<pg.PoolClient, 'query'>): PgSession {
  return {
    query: async (sql, params) => {
      const r = await client.query({ text: sql, values: params })
      return { rows: r.rows as Record<string, unknown>[], rowCount: r.rowCount, command: r.command }
    },
    exec: async (sql) => {
      // 无参数的 query 走简单查询协议，允许一次多条语句（迁移文件）
      await client.query(sql)
    },
  }
}

export function createPgPoolExecutor(connectionString: string, options: { max?: number, connectionTimeoutMs?: number } = {}): PgPoolExecutor {
  const pool = new pg.Pool({
    connectionString,
    max: options.max ?? 10,
    // 默认 0 = 无限等：PG 不可达或池被占满时请求会一直挂着，改为限时失败
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 10_000,
    types,
    application_name: 'mb-browser-server',
  })
  // 空闲连接被服务端断开时 pool 会发 error；不监听会让进程崩溃，下次取连接时自动重连
  pool.on('error', () => {})
  const base = sessionOf(pool)
  return {
    ...base,
    async transaction(fn) {
      const client = await pool.connect()
      // ROLLBACK 都失败的连接状态未知（多半已断开），不能放回池里给下一个请求用
      let broken: Error | undefined
      try {
        await client.query('BEGIN')
        const result = await fn(sessionOf(client))
        await client.query('COMMIT')
        return result
      }
      catch (err) {
        await client.query('ROLLBACK').catch((rollbackErr: unknown) => {
          broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr))
        })
        throw err
      }
      finally {
        client.release(broken)
      }
    },
    end: () => pool.end(),
  }
}
