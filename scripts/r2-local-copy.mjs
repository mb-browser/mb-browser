#!/usr/bin/env node
/**
 * 本地 Miniflare R2 业务对象清单/复制（仅演练用）。
 *
 * 只处理业务前缀：browsers/、extensions/；不复制 backups/、client-logs/、
 * extensions-staging/。通过本地 R2 metadata（SQLite）列出 key/size/etag，
 * 再用 `wrangler r2 object get|put --local --persist-to` 复制，保持 key 不变。
 *
 * 用法：
 *   node scripts/r2-local-copy.mjs inventory --persist <dir> --out <json>
 *   node scripts/r2-local-copy.mjs copy --from <dir> --to <dir> --inventory <json>
 *   node scripts/r2-local-copy.mjs verify --source <json> --persist <dir> --out <json>
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const wranglerBin = join(
  repoRoot,
  'apps',
  'api',
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler',
)
const bucketName = 'mb-browsers'
const businessPrefixes = ['browsers/', 'extensions/']

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--'))
      continue
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) {
      out[key] = next
      i++
    }
    else {
      out[key] = 'true'
    }
  }
  return out
}

function bucketDbPath(persistDir) {
  const dir = join(persistDir, 'v3', 'r2', 'miniflare-R2BucketObject')
  if (!existsSync(dir))
    throw new Error(`R2 local state not found: ${dir}`)
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.sqlite') || name === 'metadata.sqlite')
      continue
    const path = join(dir, name)
    try {
      const db = new DatabaseSync(path)
      const row = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = '_mf_objects'").get()
      db.close()
      if (row?.n)
        return path
    }
    catch {
      // 不是 R2 桶库
    }
  }
  throw new Error(`R2 bucket sqlite not found under ${dir}`)
}

function readInventory(persistDir) {
  const db = new DatabaseSync(bucketDbPath(persistDir), { readOnly: true })
  try {
    const placeholders = businessPrefixes.map(() => 'key LIKE ?').join(' OR ')
    const rows = db.prepare(
      `SELECT key, size, etag, uploaded, http_metadata FROM _mf_objects WHERE ${placeholders} ORDER BY key`,
    ).all(...businessPrefixes.map(p => `${p}%`))
    return rows.map((row) => {
      let contentType = null
      try {
        contentType = JSON.parse(row.http_metadata)?.contentType ?? null
      }
      catch {
        // 旧对象可能没有 http metadata
      }
      return {
        key: row.key,
        size: row.size,
        etag: row.etag,
        uploaded: row.uploaded,
        ...(contentType ? { contentType } : {}),
      }
    })
  }
  finally {
    db.close()
  }
}

function runWrangler(args) {
  execFileSync(wranglerBin, args, {
    cwd: join(repoRoot, 'apps', 'api'),
    stdio: 'pipe',
    windowsHide: true,
    shell: process.platform === 'win32',
  })
}

function copyObjects(fromPersist, toPersist, objects, tempDir) {
  mkdirSync(tempDir, { recursive: true })
  let copied = 0
  try {
    for (const [index, object] of objects.entries()) {
      const temp = join(tempDir, `${index}.bin`)
      runWrangler([
        'r2', 'object', 'get', `${bucketName}/${object.key}`,
        '--local', '--persist-to', fromPersist, '--file', temp,
      ])
      const putArgs = [
        'r2', 'object', 'put', `${bucketName}/${object.key}`,
        '--local', '--persist-to', toPersist, '--file', temp, '--force',
      ]
      if (object.contentType)
        putArgs.push('--content-type', object.contentType)
      runWrangler(putArgs)
      rmSync(temp, { force: true })
      copied++
      if (copied % 20 === 0)
        console.log(`[r2-copy] ${copied}/${objects.length}`)
    }
  }
  finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
  return copied
}

function compareInventories(source, target) {
  const byKey = new Map(target.map(o => [o.key, o]))
  const missing = []
  const sizeMismatch = []
  const etagMismatch = []
  for (const object of source) {
    const other = byKey.get(object.key)
    if (!other) {
      missing.push(object.key)
      continue
    }
    if (other.size !== object.size)
      sizeMismatch.push({ key: object.key, expected: object.size, actual: other.size })
    if (other.etag !== object.etag)
      etagMismatch.push({ key: object.key, expected: object.etag, actual: other.etag })
  }
  const sourceKeys = new Set(source.map(o => o.key))
  const extra = target.filter(o => !sourceKeys.has(o.key)).map(o => o.key)
  return { missing, extra, sizeMismatch, etagMismatch }
}

const [command, ...rest] = process.argv.slice(2)
const args = parseArgs(rest)

if (command === 'inventory') {
  const persist = resolve(args.persist ?? '')
  const out = resolve(args.out ?? '')
  if (!args.persist || !args.out)
    throw new Error('usage: inventory --persist <dir> --out <json>')
  const objects = readInventory(persist)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, `${JSON.stringify({
    bucket: bucketName,
    prefixes: businessPrefixes,
    generatedAt: new Date().toISOString(),
    objects,
  }, null, 2)}\n`, 'utf8')
  console.log(`[r2-inventory] ${objects.length} objects -> ${out}`)
}
else if (command === 'copy') {
  const from = resolve(args.from ?? '')
  const to = resolve(args.to ?? '')
  const inventoryPath = resolve(args.inventory ?? '')
  if (!args.from || !args.to || !args.inventory)
    throw new Error('usage: copy --from <dir> --to <dir> --inventory <json>')
  const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8'))
  const copied = copyObjects(from, to, inventory.objects ?? [], join(to, '.restore-copy-tmp'))
  console.log(`[r2-copy] copied ${copied} business objects`)
}
else if (command === 'verify') {
  const sourcePath = resolve(args.source ?? '')
  const persist = resolve(args.persist ?? '')
  const out = resolve(args.out ?? '')
  if (!args.source || !args.persist || !args.out)
    throw new Error('usage: verify --source <json> --persist <dir> --out <json>')
  const source = JSON.parse(readFileSync(sourcePath, 'utf8')).objects ?? []
  const target = readInventory(persist)
  const diff = compareInventories(source, target)
  const report = {
    generatedAt: new Date().toISOString(),
    sourceCount: source.length,
    targetCount: target.length,
    ...diff,
    ok: diff.missing.length === 0
      && diff.extra.length === 0
      && diff.sizeMismatch.length === 0
      && diff.etagMismatch.length === 0,
  }
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log(`[r2-verify] ${report.ok ? 'OK' : 'MISMATCH'} source=${source.length} target=${target.length} -> ${out}`)
  if (!report.ok)
    process.exitCode = 1
}
else {
  console.error('usage: r2-local-copy.mjs <inventory|copy|verify> ...')
  process.exit(1)
}