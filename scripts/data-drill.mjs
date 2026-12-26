#!/usr/bin/env node
/**
 * 数据保护演练辅助脚本（仅本地测试用，不参与生产构建）。
 *
 * 用法（在仓库根目录）：
 *   pnpm exec tsx scripts/data-drill.mjs crypto <evidence-dir>
 *   pnpm exec tsx scripts/data-drill.mjs restore <backup-dir> <target-sqlite> <report-json>
 *   pnpm exec tsx scripts/data-drill.mjs counts <sqlite> [table...]
 *
 * crypto: 读取 evidence-dir 下 key-a.txt / key-b.txt / secrets-before.json，
 *         验证旧密文在旧 key 可读、新 key 不可读，并验证新 key 重加密可读。
 * restore: 将 R2 备份 JSON（manifest.json + 各表分片，见 manifest.shards；旧格式为 <table>.json）逐行写入已迁移的临时 SQLite；
 *          外键检查结果与行数写入 report-json。不接触主本地 D1。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { D1_BACKUP_RESTORE_ORDER } from '../apps/api/src/lib/d1-backup.js'
import { decryptSecret, encryptSecret, isEncryptedSecret } from '../apps/api/src/lib/secret-crypto.js'

const RESTORE_ORDER = [...D1_BACKUP_RESTORE_ORDER]

/** 持久化业务表；以此判断备份是否覆盖完整。 */
const PERSISTENT_TABLES = [...RESTORE_ORDER]

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function readText(path) {
  return readFileSync(path, 'utf8').trim()
}

async function tryDecrypt(value, key) {
  try {
    return { ok: true, plaintext: await decryptSecret(value, key) }
  }
  catch (err) {
    return { ok: false, error: err?.name ?? String(err) }
  }
}

async function cryptoCheck(dir, secretsFile = `${dir}/secrets-before.json`) {
  const keyA = readText(`${dir}/key-a.txt`)
  const keyB = readText(`${dir}/key-b.txt`)
  const before = readJson(secretsFile)
  const cf = before.cf[0]
  const pp = before.pp[0]
  const br = before.br[0]

  const rows = []
  if (cf) {
    rows.push(
      { name: 'cloudflare_accounts.access_key_id', value: cf.access_key_id, expected: 'drill-access-key-id' },
      { name: 'cloudflare_accounts.secret_access_key', value: cf.secret_access_key, expected: 'drill-secret-access-key' },
    )
  }
  if (br) {
    rows.push(
      { name: 'browsers.proxy_password_enc', value: br.proxy_password_enc, expected: 'drill-legacy-pass' },
    )
  }

  const report = { encryptedPrefix: rows.length > 0 && rows.every(r => isEncryptedSecret(r.value)), rows: [] }
  for (const row of rows) {
    const a = await tryDecrypt(row.value, keyA)
    const b = await tryDecrypt(row.value, keyB)
    report.rows.push({
      name: row.name,
      keyAOk: a.ok && a.plaintext === row.expected,
      keyBOk: b.ok && b.plaintext === row.expected,
      keyBError: b.ok ? null : b.error,
    })
  }

  const ppA = pp ? await tryDecrypt(pp.config_json_enc, keyA) : { ok: false }
  const ppB = pp ? await tryDecrypt(pp.config_json_enc, keyB) : { ok: false }
  let ppAPasswordOk = false
  if (ppA.ok) {
    try {
      ppAPasswordOk = JSON.parse(ppA.plaintext).password === 'drill-proxy-pass'
    }
    catch {}
  }
  let ppBPasswordOk = false
  if (ppB.ok) {
    try {
      ppBPasswordOk = JSON.parse(ppB.plaintext).password === 'drill-proxy-pass'
    }
    catch {}
  }
  if (pp) {
    report.rows.push({
      name: 'proxy_profiles.config_json_enc',
      keyAOk: ppAPasswordOk,
      keyBOk: ppBPasswordOk,
      keyBError: ppB.ok ? null : ppB.error,
    })
  }

  const fresh = await encryptSecret('drill-new-secret', keyB)
  const freshB = await tryDecrypt(fresh, keyB)
  const freshA = await tryDecrypt(fresh, keyA)
  report.reencryptWithKeyB = {
    prefix: isEncryptedSecret(fresh),
    keyBOk: freshB.ok && freshB.plaintext === 'drill-new-secret',
    keyAOk: freshA.ok && freshA.plaintext === 'drill-new-secret',
  }

  console.log(JSON.stringify(report, null, 2))
}

function insertRows(db, table, rows) {
  if (rows.length === 0)
    return
  const columns = [...new Set(rows.flatMap(row => Object.keys(row)))]
  const columnSql = columns.map(c => `"${c}"`).join(', ')
  const placeholders = columns.map(() => '?').join(', ')
  const stmt = db.prepare(`INSERT INTO "${table}" (${columnSql}) VALUES (${placeholders})`)
  for (const row of rows) {
    const values = columns.map((column) => {
      const value = row[column]
      if (typeof value === 'boolean')
        return value ? 1 : 0
      if (value !== null && typeof value === 'object')
        return JSON.stringify(value)
      return value
    })
    stmt.run(...values)
  }
}

function restore(backupDir, targetDb, reportPath) {
  const manifest = readJson(`${backupDir}/manifest.json`)
  if (manifest.ok !== true)
    throw new Error('manifest.ok is not true; refusing to restore')

  const db = new DatabaseSync(targetDb)
  db.exec('PRAGMA foreign_keys = OFF')
  const restored = {}
  const missingFromBackup = []
  const nulledReferences = {}

  function nullOrphans(table, column, parent) {
    const result = db.prepare(
      `UPDATE "${table}" SET "${column}" = NULL
       WHERE "${column}" IS NOT NULL
         AND "${column}" NOT IN (SELECT id FROM "${parent}")`,
    ).run()
    const changes = Number(result.changes ?? 0)
    if (changes > 0)
      nulledReferences[`${table}.${column}`] = changes
  }

  db.exec('BEGIN')
  try {
    // 新迁移的 D1 自带种子行（平台标签、默认 CF 账号等）；恢复前清空本次要恢复的表。
    // 仅用于刚迁移的空库；不要对主库执行。
    for (const table of [...RESTORE_ORDER].reverse())
      db.exec(`DELETE FROM "${table}"`)
    for (const table of RESTORE_ORDER) {
      // format 2 按 manifest.shards 拼接分片；format 1 只有 `<table>.json`
      const shardFiles = manifest.shards?.[table] ?? [`${table}.json`]
      let rows = []
      try {
        for (const shard of shardFiles)
          rows = rows.concat(readJson(`${backupDir}/${shard}`))
      }
      catch {
        missingFromBackup.push(table)
        continue
      }
      insertRows(db, table, rows)
      restored[table] = rows.length
    }

    // 用户可能已在备份后被删除：可空引用置 NULL，避免恢复后外键悬空。
    nullOrphans('browsers', 'owner_user_id', 'users')
    nullOrphans('browsers', 'created_by_user_id', 'users')
    nullOrphans('browsers', 'group_id', 'browser_groups')
    nullOrphans('browsers', 'geo_lookup_template_id', 'geo_lookup_templates')
    nullOrphans('browsers', 'proxy_profile_id', 'proxy_profiles')
    nullOrphans('browser_extensions', 'created_by_user_id', 'users')
    nullOrphans('proxy_profiles', 'created_by_user_id', 'users')
    nullOrphans('browser_shares', 'granted_by_user_id', 'users')
    nullOrphans('admin_messages', 'from_user_id', 'users')
    nullOrphans('admin_messages', 'browser_id', 'browsers')
    nullOrphans('browser_access_audit', 'browser_id', 'browsers')
    nullOrphans('browser_metadata_audit', 'browser_id', 'browsers')
    nullOrphans('browser_config_audit', 'browser_id', 'browsers')
    nullOrphans('sync_log', 'browser_id', 'browsers')
    nullOrphans('package_licenses', 'browser_id', 'browsers')
    nullOrphans('package_licenses', 'created_by_user_id', 'users')
    nullOrphans('package_licenses', 'revoked_by_user_id', 'users')

    db.exec('COMMIT')
  }
  catch (err) {
    db.exec('ROLLBACK')
    throw err
  }

  const counts = {}
  for (const table of PERSISTENT_TABLES) {
    counts[table] = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n
  }

  const notCoveredByBackup = PERSISTENT_TABLES.filter(
    table => !manifest.tables.includes(table),
  )

  const fkViolations = db.prepare('PRAGMA foreign_key_check').all()
  const report = {
    manifestOk: manifest.ok,
    manifestRowCounts: manifest.rowCounts,
    manifestTables: manifest.tables,
    restored,
    counts,
    countMismatches: Object.entries(manifest.rowCounts)
      .filter(([table, expected]) => counts[table] !== expected)
      .map(([table, expected]) => ({ table, expected, actual: counts[table] })),
    missingFromBackup,
    notCoveredByBackup,
    notCoveredCounts: Object.fromEntries(
      notCoveredByBackup.map(table => [table, counts[table]]),
    ),
    nulledReferences,
    fkViolations,
  }
  writeFileSync(reportPath, JSON.stringify(report, null, 2))
  db.close()
  console.log(JSON.stringify(report, null, 2))
}

function counts(dbPath, tables) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const out = {}
  for (const table of tables) {
    out[table] = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n
  }
  db.close()
  console.log(JSON.stringify(out, null, 2))
}

const [command, ...args] = process.argv.slice(2)
if (command === 'crypto') {
  await cryptoCheck(args[0], args[1])
}
else if (command === 'restore') {
  restore(args[0], args[1], args[2])
}
else if (command === 'counts') {
  counts(args[0], args.slice(1))
}
else {
  console.error('usage: data-drill.mjs <crypto|restore|counts> ...')
  process.exit(1)
}