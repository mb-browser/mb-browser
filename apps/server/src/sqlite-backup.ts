import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, rm, stat, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline, Readable } from 'node:stream'
import { Worker } from 'node:worker_threads'
import { createGzip } from 'node:zlib'
import {
  D1_BACKUP_EXCLUDED,
  type DatabaseBackup,
  type DatabaseBackupResult,
  listAllKeys,
  pruneStampedBackups,
  stampedBackupPrefix,
} from '@mb-browser/api/backup-kit'
import type { ObjectStore } from '@mb-browser/api/object-store'

/**
 * ADR-025 自建 SQLite 日备：`VACUUM INTO` 生成一致的整库快照，
 * 在快照里清空不备份的表（会话、令牌、限流计数等，清单与 D1 备份共用 D1_BACKUP_EXCLUDED），
 * 再 VACUUM 一次把删掉的行从文件里物理抹掉，gzip 后写入对象存储。
 *
 * 布局：`backups/sqlite/<时间戳>/mb-browser.sqlite.gz` + `manifest.json`（最后写；恢复只认 ok:true）。
 *
 * 资源策略：
 * - 快照全程在 worker 线程里用独立只读连接完成，主线程只做流式 gzip 上传，请求处理不受影响；
 * - 同一时刻只跑一份（手动备份与计划任务撞上时共享同一次结果）；
 * - 动手前检查临时目录所在盘的剩余空间；worker 超时即终止并按失败处理。
 */

export const SQLITE_BACKUP_ROOT = 'backups/sqlite/'
export const SQLITE_BACKUP_FILE = 'mb-browser.sqlite.gz'
export const SQLITE_BACKUP_MANIFEST = 'manifest.json'

export interface SqliteBackupManifest {
  format: 'sqlite-snapshot'
  version: 1
  createdAt: string
  ok: boolean
  file?: string
  /** 解压后数据库文件的 sha256 / 字节数（恢复时校验）。 */
  sha256?: string
  bytes?: number
  tables?: string[]
  rowCounts?: Record<string, number>
  /** 快照里被清空的表（结构保留）。 */
  clearedTables?: string[]
  /** 快照对应的最后一条迁移；恢复到更新的代码后启动时会补齐后续迁移。 */
  lastMigration?: string | null
  error?: string
}

interface SnapshotInfo {
  tables: string[]
  rowCounts: Record<string, number>
  clearedTables: string[]
  lastMigration: string | null
  sha256: string
  bytes: number
}

/**
 * worker 线程里跑的快照脚本（CommonJS 字符串，避免打包 / tsx / vitest 对 worker 文件路径的差异）。
 * 1. 另开一条只读连接做 VACUUM INTO：WAL 下读事务不阻塞主连接写入；
 * 2. 在副本上清空排除表并 VACUUM，把删掉的行从文件里物理抹掉（新连接默认不开外键，不会级联到业务表）；
 * 3. integrity_check、行数统计、sha256。
 * 整个过程都在 worker 里同步执行，主线程事件循环不受影响。
 */
const SNAPSHOT_WORKER = `
const { parentPort, workerData } = require('node:worker_threads')
const { DatabaseSync } = require('node:sqlite')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const q = name => '"' + name.replace(/"/g, '""') + '"'
try {
  const { source, target, excluded } = workerData
  const src = new DatabaseSync(source, { readOnly: true })
  try {
    src.exec('PRAGMA busy_timeout = 5000')
    src.prepare('VACUUM INTO ?').run(target)
  }
  finally {
    src.close()
  }
  const db = new DatabaseSync(target)
  let info
  try {
    const all = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name)
    const clearedTables = all.filter(name => excluded.includes(name))
    for (const name of clearedTables)
      db.exec('DELETE FROM ' + q(name))
    db.exec('VACUUM')
    const check = db.prepare('PRAGMA integrity_check').get().integrity_check
    if (check !== 'ok')
      throw new Error('snapshot integrity check failed: ' + check)
    const tables = all.filter(name => !clearedTables.includes(name))
    const rowCounts = {}
    for (const name of tables)
      rowCounts[name] = Number(db.prepare('SELECT COUNT(*) AS n FROM ' + q(name)).get().n)
    const last = all.includes('d1_migrations') ? db.prepare('SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1').get() : undefined
    info = { tables, rowCounts, clearedTables, lastMigration: last ? last.name : null }
  }
  finally {
    db.close()
  }
  const hash = createHash('sha256')
  const fd = fs.openSync(target, 'r')
  const buf = Buffer.allocUnsafe(1024 * 1024)
  let bytes = 0
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null)
      if (n === 0)
        break
      hash.update(buf.subarray(0, n))
      bytes += n
    }
  }
  finally {
    fs.closeSync(fd)
  }
  parentPort.postMessage({ ok: true, info: { ...info, sha256: hash.digest('hex'), bytes } })
}
catch (err) {
  parentPort.postMessage({ ok: false, error: err && err.message ? err.message : String(err) })
}
`

class SnapshotTimeoutError extends Error {
  constructor(ms: number) {
    super(`snapshot did not finish within ${Math.round(ms / 1000)}s`)
    this.name = 'SnapshotTimeoutError'
  }
}

function snapshotInWorker(source: string, target: string, timeoutMs: number): Promise<SnapshotInfo> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(SNAPSHOT_WORKER, {
      eval: true,
      workerData: { source, target, excluded: Object.keys(D1_BACKUP_EXCLUDED) },
    })
    let settled = false
    const finish = (fn: () => void) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      fn()
      void worker.terminate()
    }
    // 超时终止线程，但要等它真正退出再报错：VACUUM INTO 是同步原生调用，terminate 要等它返回才生效。
    // 提前报错会让调用方在 worker 还在写时删临时文件，单飞也随之放开，下一次备份会并发再起一份快照。
    const timer = setTimeout(() => {
      if (settled)
        return
      settled = true
      worker.terminate().then(
        () => reject(new SnapshotTimeoutError(timeoutMs)),
        () => reject(new SnapshotTimeoutError(timeoutMs)),
      )
    }, timeoutMs)
    timer.unref()
    worker.once('message', (msg: { ok: true, info: SnapshotInfo } | { ok: false, error: string }) =>
      finish(() => (msg.ok ? resolve(msg.info) : reject(new Error(msg.error)))))
    worker.once('error', err => finish(() => reject(err)))
    worker.once('exit', code => finish(() => reject(new Error(`snapshot worker exited with code ${code}`))))
  })
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size
  }
  catch {
    return 0
  }
}

/**
 * 磁盘预检：快照不会大于「库 + WAL」，gzip 后的副本可能落在同一块盘（本地存储），
 * 按 1.5 倍预留，外加 64 MiB 余量；不够就在动手前失败，不把盘写满。
 */
async function ensureDiskSpace(databasePath: string, tmpDir: string): Promise<void> {
  const needed = Math.ceil((await fileSize(databasePath) + await fileSize(`${databasePath}-wal`)) * 1.5) + 64 * 1024 * 1024
  const fsStat = await statfs(tmpDir)
  const available = Number(fsStat.bavail) * Number(fsStat.bsize)
  if (available < needed)
    throw new Error(`insufficient disk space for snapshot in ${tmpDir}: need ~${Math.ceil(needed / 1048576)} MiB, available ${Math.floor(available / 1048576)} MiB`)
}

function gzipStream(path: string): ReadableStream<Uint8Array> {
  const gzip = createGzip()
  // pipeline：读文件出错时连带销毁 gzip，对象存储那头会收到流错误而不是截断的正文
  pipeline(createReadStream(path), gzip, () => {})
  return Readable.toWeb(gzip) as ReadableStream<Uint8Array>
}

export interface SqliteSnapshotBackupOptions {
  /** 数据库文件路径（worker 另开只读连接，不共用主连接）。 */
  databasePath: string
  store: ObjectStore
  /** 快照临时目录：放在数据目录里（与数据库同盘，避免 /tmp 空间不足）。 */
  tmpDir: string
  /** 快照阶段的上限，默认 30 分钟。 */
  snapshotTimeoutMs?: number
}

const DEFAULT_SNAPSHOT_TIMEOUT_MS = 30 * 60 * 1000

export function sqliteSnapshotBackup(options: SqliteSnapshotBackupOptions): DatabaseBackup {
  const { databasePath, store, tmpDir } = options
  const timeoutMs = options.snapshotTimeoutMs ?? DEFAULT_SNAPSHOT_TIMEOUT_MS
  const putJson = (key: string, value: unknown) =>
    store.put(key, JSON.stringify(value), { httpMetadata: { contentType: 'application/json' } })
  let inflight: Promise<DatabaseBackupResult> | null = null

  async function runOnce(now: Date): Promise<DatabaseBackupResult> {
    const prefix = stampedBackupPrefix(SQLITE_BACKUP_ROOT, now)
    const createdAt = now.toISOString()
    const tmp = join(tmpDir, `snapshot-${randomUUID()}.sqlite`)
    try {
      await mkdir(tmpDir, { recursive: true })
      await ensureDiskSpace(databasePath, tmpDir)
      const { sha256, bytes, ...info } = await snapshotInWorker(databasePath, tmp, timeoutMs)
      await store.put(`${prefix}${SQLITE_BACKUP_FILE}`, gzipStream(tmp), { httpMetadata: { contentType: 'application/gzip' } })
      const manifest: SqliteBackupManifest = {
        format: 'sqlite-snapshot',
        version: 1,
        createdAt,
        ok: true,
        file: SQLITE_BACKUP_FILE,
        sha256,
        bytes,
        ...info,
      }
      await putJson(`${prefix}${SQLITE_BACKUP_MANIFEST}`, manifest)
      return { ok: true, prefix, tables: info.tables, rowCounts: info.rowCounts }
    }
    catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      // 尽力清掉不完整的对象并留下 ok:false 的 manifest，便于排查；恢复只认 ok:true
      try {
        for (const key of await listAllKeys(store, prefix))
          await store.delete(key)
        await putJson(`${prefix}${SQLITE_BACKUP_MANIFEST}`, { format: 'sqlite-snapshot', version: 1, createdAt, ok: false, error } satisfies SqliteBackupManifest)
      }
      catch {
        // 清理尽力而为
      }
      return { ok: false, prefix, tables: [], rowCounts: {}, error }
    }
    finally {
      // 清理失败不能盖掉备份结果（force 只忽略 ENOENT）
      await rm(tmp, { force: true }).catch(() => {})
    }
  }

  return {
    run(now: Date) {
      // 单飞：进行中的备份直接共享结果，不并发生成第二份快照
      inflight ??= runOnce(now).finally(() => {
        inflight = null
      })
      return inflight
    },
    prune: nowMs => pruneStampedBackups(store, SQLITE_BACKUP_ROOT, nowMs),
  }
}
