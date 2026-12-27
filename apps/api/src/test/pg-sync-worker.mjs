/**
 * 测试专用：在 worker 线程里托管 PGlite，主线程经 Atomics.wait + receiveMessageOnPort 同步调用
 * （见 pg-sync-d1.ts）。这样路由测试里大量同步的 `d1.raw.prepare(...).run()` 不用改成 async。
 *
 * 结果解析器须与 adapters/pg-d1.ts 的 PG_RESULT_PARSERS 一致（int8 / numeric → number，bool → 0/1）。
 */
import { workerData } from 'node:worker_threads'
import { PGlite } from '@electric-sql/pglite'

const toNumber = value => Number(value)
const parsers = {
  20: toNumber, 21: toNumber, 23: toNumber, 1700: toNumber, 700: toNumber, 701: toNumber,
  16: value => (value === 't' || value === 'true' ? 1 : 0),
}

const { port, flag } = workerData
const signal = new Int32Array(flag)
const dbs = new Map()
let template = null
let nextId = 1

function reply(message) {
  port.postMessage(message)
  Atomics.store(signal, 0, 1)
  Atomics.notify(signal, 0)
}

function db(id) {
  const found = dbs.get(id)
  if (!found)
    throw new Error(`test database ${id} was closed (each test should create its own via createTestD1())`)
  return found
}

async function handle(msg) {
  switch (msg.op) {
    case 'init':
      template = await PGlite.create({ parsers })
      return { id: 0, ...(dbs.set(0, template), {}) }
    case 'clone': {
      const id = nextId++
      dbs.set(id, await template.clone())
      // 只保留最近的几个；更早的关闭（测试通常每个用例建一个新库）
      for (const old of [...dbs.keys()].filter(k => k !== 0 && k <= id - msg.keep)) {
        const handle = dbs.get(old)
        dbs.delete(old)
        await handle.close().catch(() => {})
      }
      return { id }
    }
    case 'query': {
      const r = await db(msg.db).query(msg.sql, msg.params)
      return { rows: r.rows, affectedRows: r.affectedRows ?? 0 }
    }
    case 'exec':
      await db(msg.db).exec(msg.sql)
      return {}
    default:
      throw new Error(`unknown op ${msg.op}`)
  }
}

port.on('message', (msg) => {
  handle(msg).then(
    result => reply({ ok: true, result }),
    err => reply({ ok: false, error: { message: err?.message ?? String(err), code: err?.code, table: err?.table, column: err?.column, constraint: err?.constraint } }),
  )
})
