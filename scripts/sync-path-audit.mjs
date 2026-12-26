#!/usr/bin/env node
/**
 * 上线前抽查（只读）：线上已有的同步版本记录是否全部符合新的路径规则。
 *
 * 服务端拒绝不合规的新 push，客户端拉取时也会校验；但上线前已经写进 R2 的版本记录不受服务端校验。
 * 本脚本逐个读取 `browsers/{id}/sync/versions/*.json`，用 shared 的 `isSafeSyncRelPath` 检查
 * `files` 的 key 与 `deleted[]`，并检查对象 hash / size 格式。只读，不修改任何对象。
 *
 * 发现项分两级：
 *   error — 新客户端会拒绝的记录（不安全路径、非法 hash / size），上线前需要处理；
 *   info  — 不影响读取的历史差异（version id 不是 UUID：路径规则只约束新 push）。
 *
 * 环境变量（S3 兼容 API，只在本机使用，不写入仓库）：见 scripts/lib/r2-s3-client.mjs
 * 需要先构建 packages/shared（`pnpm --filter @mb-browser/shared build`）。
 *
 * 用法：
 *   node scripts/sync-path-audit.mjs [--browser <id>] [--out <report.json>]
 *   node scripts/sync-path-audit.mjs --self-test
 * 退出码：0 无 error 级发现；1 有 error 级发现或运行失败；2 缺少 shared 构建。
 */
import { existsSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createR2Client } from './lib/r2-s3-client.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sharedDist = join(repoRoot, 'packages/shared/dist/index.js')
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HASH_RE = /^[a-f0-9]{64}$/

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

/**
 * 纯函数：检查一个 Browser 的全部版本记录。
 * `isSafe` 注入 shared 的 `isSafeSyncRelPath`，自测时也用真实实现。
 */
export function auditVersions(versions, isSafe) {
  const findings = []
  for (const v of versions) {
    const version = v.version ?? v.key
    if (typeof v.version !== 'string' || !UUID_RE.test(v.version))
      findings.push({ level: 'info', kind: 'non_uuid_version', version })
    const files = v.files && typeof v.files === 'object' && !Array.isArray(v.files) ? v.files : null
    if (v.files !== undefined && !files)
      findings.push({ level: 'error', kind: 'files_not_object', version })
    for (const [path, entry] of Object.entries(files ?? {})) {
      if (!isSafe(path))
        findings.push({ level: 'error', kind: 'unsafe_path', version, path })
      if (typeof entry?.hash !== 'string' || !HASH_RE.test(entry.hash))
        findings.push({ level: 'error', kind: 'bad_hash', version, path })
      if (!Number.isSafeInteger(entry?.size) || entry.size < 0)
        findings.push({ level: 'error', kind: 'bad_size', version, path })
    }
    if (v.deleted !== undefined && !Array.isArray(v.deleted))
      findings.push({ level: 'error', kind: 'deleted_not_array', version })
    for (const path of Array.isArray(v.deleted) ? v.deleted : []) {
      if (typeof path !== 'string' || !isSafe(path))
        findings.push({ level: 'error', kind: 'unsafe_deleted', version, path })
    }
  }
  return findings
}

async function loadIsSafe() {
  if (!existsSync(sharedDist)) {
    console.error(`缺少 ${sharedDist}，先运行 pnpm --filter @mb-browser/shared build。`)
    process.exit(2)
  }
  const { isSafeSyncRelPath } = await import(pathToFileURL(sharedDist).href)
  return isSafeSyncRelPath
}

async function selfTest() {
  const isSafe = await loadIsSafe()
  const h = 'a'.repeat(64)
  const findings = auditVersions([
    { version: '11111111-2222-3333-4444-555555555555', files: { 'Default/Preferences': { hash: h, size: 1 } }, deleted: ['Default/Old'] },
    { version: 'e2e-base-v1', files: { '../evil': { hash: h, size: 1 }, 'C:/x': { hash: 'zz', size: -1 } }, deleted: ['a/../b', 'ok/file'] },
    { version: '22222222-2222-3333-4444-555555555555', files: {}, deleted: [], manifestSource: 'bundle' },
  ], isSafe)
  const summary = findings.map(f => `${f.kind}:${f.path ?? ''}`).sort()
  const expected = [
    'bad_hash:C:/x',
    'bad_size:C:/x',
    'non_uuid_version:',
    'unsafe_deleted:a/../b',
    'unsafe_path:../evil',
    'unsafe_path:C:/x',
  ]
  if (JSON.stringify(summary) !== JSON.stringify(expected)) {
    console.error('[self-test] FAILED', summary)
    process.exit(1)
  }
  console.log('[self-test] ok', summary.length)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args['self-test'])
    return selfTest()
  const isSafe = await loadIsSafe()
  const r2 = createR2Client()

  const browserIds = args.browser
    ? [args.browser]
    : (await r2.list('browsers/', '/')).prefixes.map(p => p.slice('browsers/'.length, -1))

  const report = { generatedAt: new Date().toISOString(), browsers: browserIds.length, versions: 0, errors: 0, infos: 0, findings: [] }
  for (const browserId of browserIds) {
    const { keys } = await r2.list(`browsers/${browserId}/sync/versions/`)
    const versions = []
    for (const key of keys.filter(k => k.endsWith('.json')))
      versions.push({ key, ...(await r2.getJson(key)) })
    report.versions += versions.length
    const findings = auditVersions(versions, isSafe).map(f => ({ browserId, ...f }))
    const errors = findings.filter(f => f.level === 'error').length
    report.errors += errors
    report.infos += findings.length - errors
    report.findings.push(...findings)
    if (findings.length > 0)
      console.log(`[audit] ${browserId}: ${versions.length} 个版本，error ${errors}，info ${findings.length - errors}`)
  }

  console.log(`[audit] 共 ${report.browsers} 个 Browser、${report.versions} 个版本：error ${report.errors}，info ${report.infos}（只读，未修改任何对象）`)
  if (args.out) {
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`)
    console.log(`[audit] 报告已写入 ${args.out}`)
  }
  if (report.errors > 0)
    process.exit(1)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
