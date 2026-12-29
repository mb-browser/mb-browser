import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createFsObjectStore } from './fs-object-store.js'
import { sqliteSnapshotBackup } from './sqlite-backup.js'
import { listSqliteBackups } from './sqlite-restore.js'

let dir: string
let dbPath: string
let db: DatabaseSync

/** 约 48 MiB 的库：足以让同步 VACUUM INTO 在主线程上卡住明显的时间。 */
function seed(): void {
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('CREATE TABLE blobs (id INTEGER PRIMARY KEY, data BLOB)')
  db.exec('CREATE TABLE sessions (id TEXT)')
  db.exec(`INSERT INTO sessions VALUES ('secret-session')`)
  const insert = db.prepare('INSERT INTO blobs (data) VALUES (randomblob(65536))')
  db.exec('BEGIN')
  for (let i = 0; i < 768; i++)
    insert.run()
  db.exec('COMMIT')
}

// 造约 48 MiB 的库并在结束时删掉：慢的 Windows runner 上会超过默认 10s 的 hook 超时
const HOOK_TIMEOUT_MS = 60_000

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mb-backup-res-'))
  dbPath = join(dir, 'db.sqlite')
  db = new DatabaseSync(dbPath)
  seed()
}, HOOK_TIMEOUT_MS)

afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}, HOOK_TIMEOUT_MS)

function backup(snapshotTimeoutMs?: number) {
  const store = createFsObjectStore(join(dir, 'storage'))
  return { store, backup: sqliteSnapshotBackup({ databasePath: dbPath, store, tmpDir: join(dir, 'tmp'), snapshotTimeoutMs }) }
}

/**
 * 快照若在主线程同步执行要卡多久：在本机上把 worker 做的同步工作原样做一遍。
 * 用它当基准，而不是写死毫秒数——快机器上固定阈值抓不到问题，慢 CI（Windows）上又会误报。
 */
function blockingSnapshotMs(): number {
  const target = join(dir, 'baseline.sqlite')
  const started = performance.now()
  const src = new DatabaseSync(dbPath, { readOnly: true })
  src.prepare('VACUUM INTO ?').run(target)
  src.close()
  const copy = new DatabaseSync(target)
  copy.exec('VACUUM')
  copy.prepare('PRAGMA integrity_check').get()
  copy.close()
  createHash('sha256').update(readFileSync(target)).digest('hex')
  const elapsed = performance.now() - started
  rmSync(target, { force: true })
  return elapsed
}

describe('sqlite snapshot resource behaviour', { timeout: 30_000 }, () => {
  it('keeps the event loop responsive and the main connection writable', async () => {
    const blockingMs = blockingSnapshotMs()
    const { backup: b } = backup()
    let maxGap = 0
    let last = performance.now()
    const ticker = setInterval(() => {
      const now = performance.now()
      maxGap = Math.max(maxGap, now - last)
      last = now
    }, 5)
    let writes = 0
    const writer = setInterval(() => {
      db.prepare('INSERT INTO blobs (data) VALUES (zeroblob(16))').run()
      writes++
    }, 10)
    try {
      const result = await b.run(new Date('2026-12-27T03:00:00.000Z'))
      expect(result.ok).toBe(true)
      expect(result.tables).toEqual(['blobs'])
    }
    finally {
      clearInterval(ticker)
      clearInterval(writer)
    }
    expect(writes).toBeGreaterThan(0)
    // 快照在 worker 里：主线程最大停顿明显小于同样工作在主线程上同步执行的耗时
    process.stderr.write(`snapshot blocking baseline ${blockingMs.toFixed(0)}ms, max event-loop gap ${maxGap.toFixed(0)}ms\n`)
    expect(maxGap).toBeLessThan(blockingMs / 2)
  })

  it('concurrent runs share one snapshot', async () => {
    const { store, backup: b } = backup()
    const [a, c] = await Promise.all([
      b.run(new Date('2026-12-27T03:00:00.000Z')),
      b.run(new Date('2026-12-27T03:00:01.000Z')),
    ])
    expect(a).toBe(c)
    expect(await listSqliteBackups(store)).toHaveLength(1)
    // 结束后可以再跑
    expect((await b.run(new Date('2026-12-27T04:00:00.000Z'))).ok).toBe(true)
    expect(await listSqliteBackups(store)).toHaveLength(2)
  })

  it('a timed-out snapshot fails cleanly', async () => {
    const { store, backup: b } = backup(1)
    const result = await b.run(new Date('2026-12-27T03:00:00.000Z'))
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/did not finish/)
    const [entry] = await listSqliteBackups(store)
    expect(entry!.manifest).toMatchObject({ ok: false })
    // 结果返回时 worker 已退出、临时文件已清掉，不用再等
    expect(readdirSync(join(dir, 'tmp'))).toEqual([])
  })
})
