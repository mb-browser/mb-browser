import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { DatabaseSync } from 'node:sqlite'
import { createGunzip } from 'node:zlib'
import { stampedBackupPrefix } from '@mb-browser/api/backup-kit'
import type { ObjectStore } from '@mb-browser/api/object-store'
import { SQLITE_BACKUP_MANIFEST, SQLITE_BACKUP_ROOT, type SqliteBackupManifest } from './sqlite-backup.js'

/**
 * 从对象存储恢复 SQLite 日备（服务端必须已停止，由调用方用 pid 锁确认）。
 * 顺序：下载并解压到数据库旁的临时文件 → 校验 sha256 / 大小 / integrity_check →
 * 原库连同 -wal / -shm 改名为 `.pre-restore-<时间戳>` 保留 → 临时文件原子改名为数据库。
 * 任何校验失败都不会动原库。恢复后正常启动服务即可，启动时会补齐快照之后的迁移。
 */

export class RestoreError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RestoreError'
  }
}

export interface SqliteBackupEntry {
  prefix: string
  manifest: SqliteBackupManifest | null
}

/** 全部备份（新的在前）；manifest 缺失或无法解析时为 null。 */
export async function listSqliteBackups(store: ObjectStore): Promise<SqliteBackupEntry[]> {
  const prefixes: string[] = []
  let cursor: string | undefined
  do {
    const page = await store.list({ prefix: SQLITE_BACKUP_ROOT, delimiter: '/', cursor })
    prefixes.push(...page.delimitedPrefixes)
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  prefixes.sort().reverse()
  const entries: SqliteBackupEntry[] = []
  for (const prefix of prefixes) {
    let manifest: SqliteBackupManifest | null = null
    try {
      manifest = await (await store.get(`${prefix}${SQLITE_BACKUP_MANIFEST}`))?.json<SqliteBackupManifest>() ?? null
    }
    catch {
      manifest = null
    }
    entries.push({ prefix, manifest })
  }
  return entries
}

export interface RestoreOptions {
  store: ObjectStore
  databasePath: string
  /** 备份前缀（`backups/sqlite/<时间戳>/`）；省略时取最新的成功备份。 */
  prefix?: string
  now?: Date
}

export interface RestoreResult {
  prefix: string
  manifest: SqliteBackupManifest
  /** 被替换下来的原库（不存在原库时为 null）。 */
  previousPath: string | null
}

function hashTap(hash: ReturnType<typeof createHash>, counter: { bytes: number }): Transform {
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      hash.update(chunk)
      counter.bytes += chunk.byteLength
      done(null, chunk)
    },
  })
}

export async function restoreSqliteBackup(options: RestoreOptions): Promise<RestoreResult> {
  const { store, databasePath } = options
  let entry: SqliteBackupEntry | undefined
  if (options.prefix) {
    const prefix = options.prefix.endsWith('/') ? options.prefix : `${options.prefix}/`
    entry = (await listSqliteBackups(store)).find(e => e.prefix === prefix)
    if (!entry)
      throw new RestoreError(`backup not found: ${prefix}`)
  }
  else {
    entry = (await listSqliteBackups(store)).find(e => e.manifest?.ok === true)
    if (!entry)
      throw new RestoreError(`no successful backup under ${SQLITE_BACKUP_ROOT}`)
  }
  const manifest = entry.manifest
  if (!manifest || manifest.format !== 'sqlite-snapshot' || manifest.ok !== true || !manifest.file || !manifest.sha256)
    throw new RestoreError(`backup is incomplete or failed: ${entry.prefix}${manifest?.error ? ` (${manifest.error})` : ''}`)

  const object = await store.get(`${entry.prefix}${manifest.file}`)
  if (!object)
    throw new RestoreError(`backup file missing: ${entry.prefix}${manifest.file}`)

  await mkdir(dirname(databasePath), { recursive: true })
  const tmp = `${databasePath}.restore-${randomUUID()}`
  try {
    const hash = createHash('sha256')
    const counter = { bytes: 0 }
    await pipeline(Readable.fromWeb(object.body as import('node:stream/web').ReadableStream), createGunzip(), hashTap(hash, counter), createWriteStream(tmp))
    const sha256 = hash.digest('hex')
    if (sha256 !== manifest.sha256 || (manifest.bytes !== undefined && counter.bytes !== manifest.bytes))
      throw new RestoreError(`backup checksum mismatch: ${entry.prefix}${manifest.file}`)
    const check = new DatabaseSync(tmp)
    try {
      const result = check.prepare('PRAGMA integrity_check').get() as { integrity_check: string }
      if (result.integrity_check !== 'ok')
        throw new RestoreError(`restored database failed integrity check: ${result.integrity_check}`)
    }
    finally {
      check.close()
    }

    let previousPath: string | null = null
    if (existsSync(databasePath)) {
      previousPath = `${databasePath}.pre-restore-${stampedBackupPrefix('', options.now ?? new Date()).slice(0, -1)}`
      await rename(databasePath, previousPath)
      // WAL / SHM 属于原库：跟着原库走，否则新库打开时会回放旧库的 WAL
      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(`${databasePath}${suffix}`))
          await rename(`${databasePath}${suffix}`, `${previousPath}${suffix}`)
      }
    }
    await rename(tmp, databasePath)
    return { prefix: entry.prefix, manifest, previousPath }
  }
  finally {
    await rm(tmp, { force: true }).catch(() => {})
  }
}
