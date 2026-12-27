import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads'
import { openPgD1, toPgQuery, translatePgError, type PgExecutor, type PgQueryResult, type PgSession } from '../adapters/pg-d1.js'
import { applyPgMigrations } from '../adapters/pg-migrate.js'
import { readPgMigrations } from './pglite-d1.js'

/**
 * 测试基座的 PostgreSQL 模式（MB_TEST_DB=pg）：PGlite 跑在 worker 线程里，主线程同步调用，
 * 因而能提供与 node:sqlite 相同形状的同步 `raw` 接口，现有测试不用改成 async。
 * 每个测试库都 clone 自一个已迁移的模板库（约 80ms），彼此独立。
 */

const KEEP_LIVE_DATABASES = 3

let channel: { call: (msg: Record<string, unknown>) => unknown } | null = null

function connect() {
  if (channel)
    return channel
  const { port1, port2 } = new MessageChannel()
  const flag = new SharedArrayBuffer(4)
  const signal = new Int32Array(flag)
  const worker = new Worker(new URL('./pg-sync-worker.mjs', import.meta.url), {
    workerData: { port: port2, flag },
    transferList: [port2],
  })
  worker.unref()
  port1.unref()
  channel = {
    call(msg) {
      Atomics.store(signal, 0, 0)
      port1.postMessage(msg)
      // 最长等 60s：PGlite 首次初始化较慢；超时说明 worker 卡死
      if (Atomics.wait(signal, 0, 0, 60_000) === 'timed-out')
        throw new Error(`pg test worker did not answer ${String(msg.op)}`)
      const received = receiveMessageOnPort(port1)?.message as { ok: true, result: unknown } | { ok: false, error: Record<string, unknown> }
      if (!received)
        throw new Error('pg test worker answered without a message')
      if (!received.ok)
        throw Object.assign(new Error(String(received.error.message)), received.error)
      return received.result
    },
  }
  return channel
}

function sessionFor(id: number, yieldFirst: boolean): PgSession {
  const tick = () => new Promise<void>(resolve => setImmediate(resolve))
  return {
    async query(sql, params) {
      if (yieldFirst)
        await tick()
      let r: { rows: Record<string, unknown>[], affectedRows: number }
      try {
        r = connect().call({ op: 'query', db: id, sql, params }) as typeof r
      }
      catch (err) {
        // 测试里方便定位：带上出错的 SQL（单行化）
        if (err instanceof Error)
          err.message += ` [SQL: ${sql.replace(/\s+/g, ' ').slice(0, 300)}]`
        throw err
      }
      return { rows: r.rows, rowCount: r.affectedRows, command: commandOf(sql) } satisfies PgQueryResult
    },
    async exec(sql) {
      if (yieldFirst)
        await tick()
      connect().call({ op: 'exec', db: id, sql })
    },
  }
}

function commandOf(sql: string): string {
  const m = sql.replace(/^(\s|--[^\n]*\n)+/, '').match(/^(WITH\b[\s\S]*?\)\s*)?(\w+)/i)
  return (m?.[2] ?? '').toUpperCase()
}

function executorFor(id: number): PgExecutor {
  // 与 sqlite-d1.ts 一致：每个异步调用先让出一次事件循环，Promise.all 发起的并发请求会在 await 处交错
  const outer = sessionFor(id, true)
  // 事务内的语句不再让出：它们之间只有微任务，其它请求插不进同一连接上的事务
  const inner = sessionFor(id, false)
  return {
    ...outer,
    async transaction(fn) {
      await new Promise<void>(resolve => setImmediate(resolve))
      connect().call({ op: 'exec', db: id, sql: 'BEGIN' })
      try {
        const result = await fn(inner)
        connect().call({ op: 'exec', db: id, sql: 'COMMIT' })
        return result
      }
      catch (err) {
        connect().call({ op: 'exec', db: id, sql: 'ROLLBACK' })
        throw err
      }
    },
  }
}

/** 模块加载时调用一次（顶层 await）：起 worker、建模板库并跑 migrations-pg。 */
export async function initPgTemplate(): Promise<void> {
  connect().call({ op: 'init' })
  await applyPgMigrations(executorFor(0), readPgMigrations())
}

/** node:sqlite 形状的同步接口（测试准备数据用）；SQL 须是两种方言通用的写法。 */
export interface SyncRaw {
  prepare: (sql: string) => {
    run: (...params: unknown[]) => { changes: number, lastInsertRowid: number }
    get: (...params: unknown[]) => Record<string, unknown> | undefined
    all: (...params: unknown[]) => Record<string, unknown>[]
  }
  exec: (sql: string) => void
}

export function createPgSyncD1(): D1Database & { raw: SyncRaw, dialect: 'pg' } {
  const { id } = connect().call({ op: 'clone', keep: KEEP_LIVE_DATABASES }) as { id: number }
  const query = (sql: string, params: unknown[]) => {
    try {
      const q = toPgQuery(sql, params)
      return connect().call({ op: 'query', db: id, sql: q.sql, params: q.params }) as { rows: Record<string, unknown>[], affectedRows: number }
    }
    catch (err) {
      if (err instanceof Error)
        err.message += ` [raw SQL: ${sql.replace(/\s+/g, ' ').slice(0, 300)}]`
      throw translatePgError(err)
    }
  }
  const raw: SyncRaw = {
    prepare: sql => ({
      run: (...params) => {
        const r = query(sql, params)
        return { changes: /^\s*(insert|update|delete)\b/i.test(sql) ? r.affectedRows : 0, lastInsertRowid: 0 }
      },
      get: (...params) => query(sql, params).rows[0],
      all: (...params) => query(sql, params).rows,
    }),
    exec: (sql) => {
      connect().call({ op: 'exec', db: id, sql })
    },
  }
  return Object.assign(openPgD1(executorFor(id)), { raw, dialect: 'pg' as const })
}
