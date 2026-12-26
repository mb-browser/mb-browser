#!/usr/bin/env node
/**
 * D1 + R2 业务恢复验证（本地隔离，opt-in）。
 *
 * 顺序：
 *   源 D1/R2 迁移 → 源 API → 造真实 Browser/扩展/代理 → 保留数据 → D1 备份
 *   → 停源 API → 下载 D1 备份 + 复制 R2 业务对象
 *   → 目标 D1 迁移/恢复 + 目标 R2 → 目标 API → 恢复后的 Browser 业务 E2E。
 *
 * 不连接生产、不使用真实 R2 凭证；源/目标均使用 --persist-to 隔离目录。
 * 用法：
 *   pnpm exec tsx scripts/d1-r2-restore-drill.mjs \
 *     --node-json test-results/proxy-node.json \
 *     --expect-country <ISO 国家码> --expect-timezone <IANA 时区> --expect-locale <语言标签>
 *
 * 必填：--expect-country / --expect-timezone / --expect-locale（代理出口节点应解析出的地理信息，
 *   例如 `--expect-country US --expect-timezone America/New_York --expect-locale en-US`）。
 * 可选：--source-port 8793 --target-port 8794 --keep-persist
 */
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const apiCwd = join(repoRoot, 'apps', 'api')
const desktopCwd = join(repoRoot, 'apps', 'desktop')
const isWin = process.platform === 'win32'
const wranglerBin = join(apiCwd, 'node_modules', '.bin', isWin ? 'wrangler.cmd' : 'wrangler')
const playwrightBin = join(desktopCwd, 'node_modules', '.bin', isWin ? 'playwright.cmd' : 'playwright')
const pnpmBin = isWin ? 'pnpm.cmd' : 'pnpm'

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

const args = parseArgs(process.argv.slice(2))
const runId = new Date().toISOString().replace(/[:.]/g, '-')
const runDir = resolve(args['run-dir'] ?? join(repoRoot, 'test-results', 'd1-r2-restore', runId))
const sourcePersist = join(runDir, 'source-persist')
const targetPersist = join(runDir, 'target-persist')
const sourcePort = Number(args['source-port'] ?? 8787)
const targetPort = Number(args['target-port'] ?? sourcePort)
const sourceBase = `http://127.0.0.1:${sourcePort}`
const targetBase = `http://127.0.0.1:${targetPort}`
const nodeJson = resolve(args['node-json'] ?? join(repoRoot, 'test-results', 'proxy-node.json'))
const expectCountry = args['expect-country']
const expectTimezone = args['expect-timezone']
const expectLocale = args['expect-locale']
// 期望值取决于所用代理节点的出口位置，不设默认值
if (!expectCountry || !expectTimezone || !expectLocale || [expectCountry, expectTimezone, expectLocale].includes('true')) {
  console.error([
    'usage: node scripts/d1-r2-restore-drill.mjs --node-json <node.json> \\',
    '         --expect-country <ISO country code> --expect-timezone <IANA timezone> --expect-locale <BCP 47 tag>',
    '       [--source-port 8793] [--target-port 8794] [--keep-persist] [--stop] [--run-dir <dir>]',
    'missing required: --expect-country, --expect-timezone and --expect-locale (the geo the proxy exit node resolves to)',
  ].join('\n'))
  process.exit(2)
}
const keepPersist = args['keep-persist'] === 'true'
const verifyStop = args.stop === 'true'
const sourceDataPath = join(runDir, 'source-data.json')
const backupDir = join(runDir, 'd1-backup')
const sourceInventory = join(runDir, 'r2-source-inventory.json')
const targetInventory = join(runDir, 'r2-target-inventory.json')
const r2VerifyPath = join(runDir, 'r2-verify.json')
const d1RestoreReport = join(runDir, 'd1-restore-report.json')
const reportPath = join(runDir, 'report.json')
const apiEnvPath = join(runDir, 'drill.env')

const started = Date.now()
const children = new Set()
let currentStep = 'init'

function log(message, ctx) {
  const suffix = ctx === undefined ? '' : ` ${JSON.stringify(ctx)}`
  console.log(`[d1-r2] ${message}${suffix}`)
}

function writeStep(step, extra = {}) {
  currentStep = step
  writeFileSync(reportPath, `${JSON.stringify({
    runId,
    step,
    startedAt: new Date(started).toISOString(),
    elapsedMs: Date.now() - started,
    ...extra,
  }, null, 2)}\n`, 'utf8')
}

function run(cmd, cmdArgs, options = {}) {
  return execFileSync(cmd, cmdArgs, {
    cwd: options.cwd ?? repoRoot,
    env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false', ...options.env },
    stdio: options.stdio ?? 'pipe',
    timeout: options.timeout ?? 900_000,
    windowsHide: true,
    shell: options.shell ?? isWin,
  })
}

function wrangler(cmdArgs, options = {}) {
  return run(wranglerBin, cmdArgs, { cwd: apiCwd, ...options })
}

function stopChild(child) {
  if (!child?.pid)
    return
  try {
    if (isWin)
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    else
      process.kill(-child.pid, 'SIGTERM')
  }
  catch {
    // 已退出
  }
  children.delete(child)
}

function stopAll() {
  for (const child of [...children])
    stopChild(child)
}

async function waitForHealth(baseUrl, child, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child && child.exitCode != null)
      throw new Error(`API exited before health (${baseUrl}), code=${child.exitCode}`)
    try {
      const res = await fetch(`${baseUrl}/health`)
      if (res.ok)
        return
    }
    catch {
      // 启动中
    }
    await new Promise(r => setTimeout(r, 500))
  }
  throw new Error(`API not healthy: ${baseUrl}`)
}

function startApi(persist, port, label) {
  const logPath = join(runDir, `api-${label}.log`)
  const logStream = createWriteStream(logPath, { flags: 'a' })
  const child = spawn(wranglerBin, [
    'dev',
    '--port', String(port),
    '--persist-to', persist,
    '--env-file', apiEnvPath,
    '--var', 'ENVIRONMENT:local',
    '--show-interactive-dev-session=false',
  ], {
    cwd: apiCwd,
    env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: !isWin,
    windowsHide: true,
    shell: isWin,
  })
  child.stdout?.pipe(logStream)
  child.stderr?.pipe(logStream)
  children.add(child)
  return { child, logPath }
}

async function login(baseUrl) {
  const res = await fetch(`${baseUrl}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: process.env.E2E_USERNAME ?? 'admin',
      password: process.env.E2E_PASSWORD ?? 'IgNDM84KjGxrcWyT',
      audience: 'admin',
      clientType: 'admin',
      machineId: 'd1-r2-restore-drill',
    }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok || !body?.success || !body?.data?.accessToken)
    throw new Error(`login failed: ${res.status} ${JSON.stringify(body)}`)
  return body.data.accessToken
}

function findD1Sqlite(persist) {
  const dir = join(persist, 'v3', 'd1', 'miniflare-D1DatabaseObject')
  if (!existsSync(dir))
    throw new Error(`D1 local state not found: ${dir}`)
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.sqlite') || name === 'metadata.sqlite')
      continue
    const path = join(dir, name)
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'").get()
      if (row)
        return path
    }
    finally {
      db.close()
    }
  }
  throw new Error(`D1 database with users table not found under ${dir}`)
}

function downloadD1Backup(prefix) {
  mkdirSync(backupDir, { recursive: true })
  wrangler([
    'r2', 'object', 'get', `mb-browsers/${prefix}manifest.json`,
    '--local', '--persist-to', sourcePersist, '--file', join(backupDir, 'manifest.json'),
  ])
  const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8'))
  if (manifest.ok !== true)
    throw new Error('backup manifest.ok is not true')
  for (const table of manifest.tables ?? []) {
    // 大表按 manifest.shards 分片；旧备份只有 `<table>.json`
    for (const shard of manifest.shards?.[table] ?? [`${table}.json`]) {
      wrangler([
        'r2', 'object', 'get', `mb-browsers/${prefix}${shard}`,
        '--local', '--persist-to', sourcePersist, '--file', join(backupDir, shard),
      ])
    }
  }
  return manifest
}

function runNodeScript(script, scriptArgs) {
  return run(process.execPath, [join(repoRoot, 'scripts', script), ...scriptArgs], { cwd: repoRoot, shell: false })
}

async function main() {
  mkdirSync(runDir, { recursive: true })
  if (!existsSync(nodeJson))
    throw new Error(`node fixture not found: ${nodeJson}`)
  if (existsSync(sourcePersist) || existsSync(targetPersist))
    throw new Error(`run dir already has persist state: ${runDir}`)

  writeFileSync(apiEnvPath, [
    `JWT_SECRET=${randomBytes(32).toString('hex')}`,
    `CONFIG_ENCRYPTION_KEY=${randomBytes(32).toString('hex')}`,
  ].join('\n') + '\n', 'utf8')

  log('migrate source D1')
  writeStep('source-migrate')
  wrangler(['d1', 'migrations', 'apply', 'mb-browser-db', '--local', '--persist-to', sourcePersist])

  log('start source API', { port: sourcePort })
  const sourceApi = startApi(sourcePersist, sourcePort, 'source')
  await waitForHealth(sourceBase, sourceApi.child)

  log('seed source Browser/extension/proxy via API')
  writeStep('source-seed')
  runNodeScript('seed-d1-r2-source.mjs', [
    '--base', sourceBase,
    '--node-json', nodeJson,
    '--out', sourceDataPath,
    '--expect-country', expectCountry,
    '--expect-timezone', expectTimezone,
    '--expect-locale', expectLocale,
  ])
  if (!existsSync(sourceDataPath))
    throw new Error('source seed did not write source-data.json')
  const sourceData = JSON.parse(readFileSync(sourceDataPath, 'utf8'))

  log('run D1 backup')
  writeStep('source-backup')
  const token = await login(sourceBase)
  const backupRes = await fetch(`${sourceBase}/api/admin/ops/d1-backup`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  })
  const backup = await backupRes.json()
  if (!backupRes.ok || backup.ok !== true)
    throw new Error(`D1 backup failed: ${backupRes.status} ${JSON.stringify(backup)}`)

  log('stop source API')
  stopChild(sourceApi.child)
  await new Promise(r => setTimeout(r, 1_000))

  log('download D1 backup and inventory R2')
  writeStep('source-export')
  const manifest = downloadD1Backup(backup.prefix)
  runNodeScript('r2-local-copy.mjs', ['inventory', '--persist', sourcePersist, '--out', sourceInventory])
  const sourceInventoryData = JSON.parse(readFileSync(sourceInventory, 'utf8'))
  if (sourceInventoryData.objects.length === 0)
    throw new Error('source R2 inventory is empty')

  log('migrate target D1')
  writeStep('target-migrate')
  mkdirSync(targetPersist, { recursive: true })
  wrangler(['d1', 'migrations', 'apply', 'mb-browser-db', '--local', '--persist-to', targetPersist])
  const targetSqlite = findD1Sqlite(targetPersist)

  log('restore D1 into target')
  writeStep('target-restore')
  run(pnpmBin, [
    'exec', 'tsx', 'scripts/data-drill.mjs', 'restore',
    backupDir, targetSqlite, d1RestoreReport,
  ], { cwd: repoRoot })
  const restoreReport = JSON.parse(readFileSync(d1RestoreReport, 'utf8'))
  if (restoreReport.countMismatches?.length || restoreReport.fkViolations?.length)
    throw new Error(`D1 restore validation failed: ${JSON.stringify(restoreReport)}`)

  log('copy R2 business objects')
  writeStep('target-r2-copy')
  runNodeScript('r2-local-copy.mjs', [
    'copy', '--from', sourcePersist, '--to', targetPersist, '--inventory', sourceInventory,
  ])
  runNodeScript('r2-local-copy.mjs', [
    'verify', '--source', sourceInventory, '--persist', targetPersist, '--out', r2VerifyPath,
  ])
  const r2Verify = JSON.parse(readFileSync(r2VerifyPath, 'utf8'))
  if (!r2Verify.ok)
    throw new Error(`R2 verification failed: ${JSON.stringify(r2Verify)}`)

  log('start target API', { port: targetPort })
  writeStep('target-api')
  const targetApi = startApi(targetPersist, targetPort, 'target')
  await waitForHealth(targetBase, targetApi.child)

  log('verify restored Browser business flow')
  writeStep('target-e2e')
  run(playwrightBin, ['test', 'e2e/d1-r2-restore-verify.spec.ts'], {
    cwd: desktopCwd,
    env: {
      E2E_API_URL: targetBase,
      E2E_SKIP_BUILD: '1',
      E2E_RESTORE_BROWSER_ID: sourceData.browserId,
      E2E_RESTORE_BROWSER_NAME: sourceData.browserName,
      E2E_RESTORE_USERNAME: sourceData.username,
      E2E_RESTORE_PASSWORD: sourceData.password,
      // 默认跳过：本地 workerd 的 Stop 同步可能长时间阻塞；--stop 显式开启。
      E2E_SKIP_STOP: verifyStop ? '0' : '1',
      E2E_STOP_TIMEOUT_MS: '600000',
      E2E_PROXY_EXPECT_COUNTRY: sourceData.expectedCountry ?? expectCountry,
      E2E_PROXY_EXPECT_TIMEZONE: sourceData.expectedTimezone ?? expectTimezone,
      E2E_PROXY_EXPECT_LOCALE: sourceData.expectedLocale ?? expectLocale,
    },
  })

  stopChild(targetApi.child)
  await new Promise(r => setTimeout(r, 1_000))

  const report = {
    runId,
    ok: true,
    elapsedMs: Date.now() - started,
    nodeJson,
    sourceData: {
      browserId: sourceData.browserId,
      browserName: sourceData.browserName,
      profileId: sourceData.profileId,
    },
    source: {
      port: sourcePort,
      backupPrefix: backup.prefix,
      backupTables: manifest.tables?.length ?? null,
      backupRowCounts: backup.rowCounts,
      r2Objects: sourceInventoryData.objects.length,
    },
    target: {
      port: targetPort,
      d1Restore: {
        countMismatches: restoreReport.countMismatches,
        fkViolations: restoreReport.fkViolations,
      },
      r2: {
        sourceCount: r2Verify.sourceCount,
        targetCount: r2Verify.targetCount,
        missing: r2Verify.missing.length,
        extra: r2Verify.extra.length,
        sizeMismatch: r2Verify.sizeMismatch.length,
        etagMismatch: r2Verify.etagMismatch.length,
      },
      businessE2E: verifyStop
        ? 'passed (start + extension + proxy/geo + stop)'
        : 'passed (start + extension + proxy/geo; stop skipped in local drill)',
    },
    evidence: {
      runDir,
      sourceInventory,
      targetInventory,
      r2Verify: r2VerifyPath,
      d1RestoreReport,
      sourceApiLog: join(runDir, 'api-source.log'),
      targetApiLog: join(runDir, 'api-target.log'),
    },
  }
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  log('PASS', { report: reportPath, elapsedMs: report.elapsedMs })

  // 证据目录只保留结果/库存/日志；测试 key、临时用户密码和 D1 备份 JSON 不落盘。
  rmSync(apiEnvPath, { force: true })
  rmSync(sourceDataPath, { force: true })
  rmSync(backupDir, { recursive: true, force: true })

  if (!keepPersist) {
    rmSync(sourcePersist, { recursive: true, force: true })
    rmSync(targetPersist, { recursive: true, force: true })
  }
}

try {
  await main()
}
catch (error) {
  writeFileSync(reportPath, `${JSON.stringify({
    runId,
    ok: false,
    step: currentStep,
    elapsedMs: Date.now() - started,
    error: error instanceof Error ? error.message : String(error),
  }, null, 2)}\n`, 'utf8')
  console.error(`[d1-r2] FAIL at ${currentStep}:`, error instanceof Error ? error.message : error)
  process.exitCode = 1
}
finally {
  stopAll()
  // 失败时也清掉临时 env/测试用户密码；D1 备份目录保留供排查。
  rmSync(apiEnvPath, { force: true })
  rmSync(sourceDataPath, { force: true })
}