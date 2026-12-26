#!/usr/bin/env node
/**
 * staging / 发布顺序本地等价演练。
 *
 * 顺序：隔离 D1 迁移 → 本地 Worker（wrangler dev）→ Admin 构建 → Desktop 构建
 *       → 完整路径 E2E → 旧客户端/新 API 兼容性 → 回滚步骤核查 → 清理。
 *
 * 隔离原则：
 * - D1/R2 状态只写入 --persist-to 目录（默认 os.tmpdir 下的新目录），不触碰 apps/api/.wrangler；
 * - API 使用独立端口（默认 8791），不与 8787 的本地开发 API 冲突；
 * - 不部署、不登录 Cloudflare、不读取生产凭证；
 * - E2E 节点只从 --node-json 读取（默认 test-results/proxy-node.json）。
 *
 * 用法（macOS）：
 *   export PATH=/opt/homebrew/bin:$PATH
 *   node scripts/staging-release-drill.mjs --port 8791 \
 *     --node-json test-results/proxy-node.json
 *
 * 可选：--skip-build --skip-e2e --skip-compat --keep-api --expect-country US ...
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const isWin = process.platform === 'win32'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const apiCwd = join(root, 'apps/api')
const adminCwd = join(root, 'apps/admin')
const desktopCwd = join(root, 'apps/desktop')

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
const port = Number(args.port ?? process.env.STAGING_DRILL_PORT ?? 8791)
const apiBaseUrl = `http://127.0.0.1:${port}`
const persistTo = resolve(args['persist-to'] ?? join(tmpdir(), `mb-staging-drill-${runId}`))
const evidenceDir = resolve(args['evidence-dir'] ?? join(root, 'test-results', 'staging-release-drill', runId))
const nodeJson = resolve(args['node-json'] ?? join(root, 'test-results', 'proxy-node.json'))
const expectCountry = args['expect-country'] ?? process.env.E2E_PROXY_EXPECT_COUNTRY ?? 'US'
const expectTimezone = args['expect-timezone'] ?? process.env.E2E_PROXY_EXPECT_TIMEZONE ?? 'America/Los_Angeles'
const expectLocale = args['expect-locale'] ?? process.env.E2E_PROXY_EXPECT_LOCALE ?? 'en-US'
const expectIp = args['expect-ip'] ?? process.env.E2E_PROXY_EXPECT_IP ?? ''
const skipBuild = args['skip-build'] === 'true'
const skipE2e = args['skip-e2e'] === 'true'
const skipCompat = args['skip-compat'] === 'true'
const keepApi = args['keep-api'] === 'true'

mkdirSync(evidenceDir, { recursive: true })

const steps = []
const envBase = {
  ...process.env,
  PATH: [dirname(process.execPath), process.env.PATH ?? ''].join(delimiter),
  NO_COLOR: '1',
  CI: '1',
  WRANGLER_SEND_METRICS: 'false',
}

function rel(path) {
  return relative(root, path).replace(/\\/g, '/')
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function resolveBin(pkgDir, name) {
  const ext = isWin ? '.cmd' : ''
  const candidates = [
    join(root, pkgDir, 'node_modules', '.bin', `${name}${ext}`),
    join(root, 'node_modules', '.bin', `${name}${ext}`),
  ]
  const found = candidates.find(p => existsSync(p))
  if (!found)
    throw new Error(`未找到本地可执行文件 ${name}（看过 ${candidates.map(rel).join(', ')}）`)
  return found
}

function runStep(stepId, title, cmd, cmdArgs, options = {}) {
  const logPath = join(evidenceDir, `${stepId}-${options.logName ?? 'step'}.log`)
  const startedAt = new Date()
  const started = Date.now()
  const result = spawnSync(cmd, cmdArgs, {
    cwd: options.cwd ?? root,
    env: { ...envBase, ...(options.env ?? {}) },
    timeout: options.timeout ?? 300_000,
    maxBuffer: 64 * 1024 * 1024,
    encoding: 'utf8',
    shell: isWin,
  })
  const durationMs = Date.now() - started
  const stdout = result.stdout ?? ''
  const stderr = result.stderr ?? ''
  const ok = !result.error && result.status === 0
  writeFileSync(logPath, [
    `# ${title}`,
    `command: ${cmd} ${cmdArgs.join(' ')}`,
    `cwd: ${relative(root, options.cwd ?? root)}`,
    `started: ${startedAt.toISOString()}`,
    `exit: ${result.status}`,
    result.error ? `error: ${result.error.message}` : '',
    '',
    '--- stdout ---',
    stdout,
    '--- stderr ---',
    stderr,
    '',
  ].join('\n'), 'utf8')
  steps.push({ id: stepId, title, ok, durationMs, log: rel(logPath), note: result.error?.message ?? null })
  console.log(`[${stepId}] ${ok ? 'OK  ' : 'FAIL'} ${title} (${(durationMs / 1000).toFixed(1)}s) → ${rel(logPath)}`)
  if (!ok && options.printFailure !== false) {
    const tail = `${stdout}\n${stderr}`.trim().split('\n').slice(-12).join('\n')
    console.error(tail)
  }
  return { ok, stdout, stderr, status: result.status, error: result.error ?? null }
}

function runNode(stepId, title, script, scriptArgs, options = {}) {
  return runStep(stepId, title, process.execPath, [script, ...scriptArgs], options)
}

async function fetchJson(path, init) {
  const res = await fetch(`${apiBaseUrl}${path}`, init)
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  }
  catch {
    // 保留文本
  }
  return { status: res.status, ok: res.ok, json, text, headers: res.headers }
}

async function login(audience, attempt = 0) {
  const res = await fetchJson('/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: process.env.E2E_USERNAME ?? 'admin',
      password: process.env.E2E_PASSWORD ?? 'IgNDM84KjGxrcWyT',
      audience,
      clientType: audience === 'admin' ? 'admin' : 'cli',
      machineId: 'staging-release-drill',
    }),
  })
  if (res.status === 429 && attempt < 2) {
    const retryAfter = Number.parseInt(res.headers.get('retry-after') ?? '5', 10)
    await new Promise(r => setTimeout(r, (Number.isFinite(retryAfter) ? retryAfter : 5) * 1000 + 250))
    return login(audience, attempt + 1)
  }
  if (!res.ok || !res.json?.success || !res.json?.data?.accessToken)
    throw new Error(`login(${audience}) failed: ${res.status}`)
  return res.json.data.accessToken
}

async function ensureDefaultAccount() {
  const adminToken = await login('admin')
  const headers = { Authorization: `Bearer ${adminToken}` }
  const current = await fetchJson('/api/admin/cloudflare-accounts', { headers })
  const accounts = Array.isArray(current.json) ? current.json : []
  if (accounts.some(a => a.isDefault && a.status === 'active'))
    return { created: false, useWorkerProxy: accounts.find(a => a.isDefault)?.useWorkerProxy ?? null }

  const res = await fetchJson('/api/admin/cloudflare-accounts', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'staging-drill-local-r2',
      accountId: 'staging-drill-account',
      r2Bucket: 'mb-browsers',
      accessKeyId: 'staging-drill-access-key',
      secretAccessKey: 'staging-drill-secret-key',
      isDefault: true,
      useWorkerProxy: true,
      status: 'active',
    }),
  })
  if (res.status !== 201)
    throw new Error(`create cloudflare account failed: ${res.status}`)
  return { created: true, useWorkerProxy: res.json?.useWorkerProxy ?? null }
}

function wranglerD1Query(command, logName) {
  const res = runStep('01b', `D1 查询: ${logName}`, resolveBin('apps/api', 'wrangler'),
    ['d1', 'execute', 'mb-browser-db', '--local', '--persist-to', persistTo, '--command', command, '--json'],
    { cwd: apiCwd, timeout: 120_000, logName, printFailure: true })
  if (!res.ok)
    return { ok: false, rows: [] }
  const start = res.stdout.indexOf('[')
  const end = res.stdout.lastIndexOf(']')
  if (start < 0 || end < start)
    return { ok: false, rows: [] }
  try {
    const parsed = JSON.parse(res.stdout.slice(start, end + 1))
    return { ok: true, rows: parsed?.[0]?.results ?? [] }
  }
  catch {
    return { ok: false, rows: [] }
  }
}

async function waitForHealth(timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs
  let lastError = 'not started'
  while (Date.now() < deadline) {
    if (apiChildExited)
      throw new Error(`API 进程提前退出（${apiExitInfo}）`)
    try {
      const res = await fetch(`${apiBaseUrl}/health`)
      if (res.ok)
        return await res.json()
      lastError = `HTTP ${res.status}`
    }
    catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
    }
    await new Promise(r => setTimeout(r, 500))
  }
  throw new Error(`API health timeout: ${lastError}`)
}

function listProcesses() {
  if (isWin)
    return []
  const res = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (res.status !== 0)
    return []
  return res.stdout.split('\n').map((line) => {
    const match = line.match(/^\s*(\d+)\s+(.*)$/)
    return match ? { pid: Number(match[1]), command: match[2] } : null
  }).filter(Boolean)
}

function matchingProcesses(patterns) {
  return listProcesses().filter(p => patterns.some(pattern => p.command.includes(pattern)))
}

function pidSet(procs) {
  return new Set(procs.map(p => p.pid))
}

function killProcessGroup(pid) {
  if (isWin) {
    spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' })
    return
  }
  try {
    process.kill(-pid, 'SIGTERM')
  }
  catch {
    try {
      process.kill(pid, 'SIGTERM')
    }
    catch {}
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  }
  catch {
    return false
  }
}

async function portIsClosed() {
  try {
    await fetch(`${apiBaseUrl}/health`, { signal: AbortSignal.timeout(1_500) })
    return false
  }
  catch {
    return true
  }
}

function walkFiles(dir, limit = 5000) {
  const out = []
  if (!existsSync(dir))
    return out
  const queue = [dir]
  while (queue.length > 0 && out.length < limit) {
    const current = queue.shift()
    for (const name of readdirSync(current)) {
      const full = join(current, name)
      const stat = statSync(full)
      if (stat.isDirectory())
        queue.push(full)
      else
        out.push({ path: full, size: stat.size })
    }
  }
  return out
}

function buildSummary(extra) {
  const lines = []
  lines.push(`# staging release drill — ${runId}`)
  lines.push('')
  lines.push(`- 平台：${process.platform} ${process.arch}`)
  lines.push(`- Node：${process.version}`)
  lines.push(`- 仓库：${root}`)
  lines.push(`- 隔离持久化目录：${persistTo}`)
  lines.push(`- API：${apiBaseUrl}`)
  lines.push(`- 证据目录：${evidenceDir}`)
  lines.push('')
  lines.push('## 步骤')
  lines.push('')
  lines.push('| # | 步骤 | 结果 | 耗时 | 日志 |')
  lines.push('|---|------|------|------|------|')
  for (const step of steps)
    lines.push(`| ${step.id} | ${step.title} | ${step.ok ? 'PASS' : 'FAIL'} | ${(step.durationMs / 1000).toFixed(1)}s | ${step.log} |`)
  lines.push('')
  for (const [title, value] of Object.entries(extra ?? {})) {
    lines.push(`## ${title}`)
    lines.push('')
    lines.push(typeof value === 'string' ? value : `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``)
    lines.push('')
  }
  return `${lines.join('\n')}\n`
}

// ---------------------------------------------------------------------------
// 0. 环境与前置检查
// ---------------------------------------------------------------------------
console.log(`evidencing to ${evidenceDir}`)
console.log(`isolated persist dir ${persistTo}`)
console.log(`api ${apiBaseUrl}`)

if (!existsSync(join(apiCwd, '.dev.vars'))) {
  console.error('缺少 apps/api/.dev.vars（本地 API 需要 JWT_SECRET + CONFIG_ENCRYPTION_KEY）。')
  process.exit(2)
}
if (!existsSync(nodeJson)) {
  console.error(`缺少 E2E 节点文件：${nodeJson}（只允许 test-results/ 下的本地忽略文件）`)
  process.exit(2)
}
if (!skipBuild && !existsSync(join(root, 'node_modules'))) {
  console.error('缺少 node_modules，先安装依赖。')
  process.exit(2)
}

const envSnapshot = {
  platform: `${process.platform} ${process.arch}`,
  node: process.version,
  port,
  persistTo,
  nodeJson: rel(nodeJson),
  expectCountry,
  expectTimezone,
  expectLocale,
  skipBuild,
  skipE2e,
  skipCompat,
}
writeFileSync(join(evidenceDir, '00-environment.json'), `${JSON.stringify(envSnapshot, null, 2)}\n`, 'utf8')

const baselineMihomo = matchingProcesses(['vendor/proxy-core/mihomo'])
const baselineElectron = matchingProcesses(['node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'])
const baselineApi = matchingProcesses([persistTo])

let apiChild = null
let apiExitInfo = null
let apiChildExited = false
let apiLogStream = null
let cleanupReport = null
let summaryWritten = false

// ---------------------------------------------------------------------------
// 1. D1 迁移（隔离目录）
// ---------------------------------------------------------------------------
try {
  const migration = runStep('01', 'D1 迁移（隔离 --persist-to）', resolveBin('apps/api', 'wrangler'),
    ['d1', 'migrations', 'apply', 'mb-browser-db', '--local', '--persist-to', persistTo],
    { cwd: apiCwd, timeout: 240_000, logName: 'migrations' })

  const applied = wranglerD1Query(
    'SELECT name FROM d1_migrations ORDER BY id',
    'migrations-list',
  )
  const names = applied.rows.map(r => String(r.name ?? ''))
  const tail = names.slice(-4)
  const expectedTail = [
    '0010_browser_extensions.sql',
    '0011_proxy_profiles.sql',
    '0012_remove_dead_geo_template.sql',
    '0013_extension_permissions.sql',
  ]
  steps.push({
    id: '01c',
    title: '迁移顺序 0010→0011→0012→0013',
    ok: JSON.stringify(tail) === JSON.stringify(expectedTail),
    durationMs: 0,
    log: rel(join(evidenceDir, '01b-migrations-list.log')),
    note: tail.join(','),
  })
  console.log(`[01c] ${JSON.stringify(tail) === JSON.stringify(expectedTail) ? 'OK  ' : 'FAIL'} 迁移顺序 ${tail.join(' → ')}`)

  const tables = wranglerD1Query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('browser_extensions','proxy_profiles') ORDER BY name",
    'schema-tables',
  )
  const tableNames = tables.rows.map(r => String(r.name ?? ''))
  const browserColumns = wranglerD1Query("SELECT name FROM pragma_table_info('browsers')", 'schema-browser-columns')
  const browserColumnNames = browserColumns.rows.map(r => String(r.name ?? ''))
  const extensionColumns = wranglerD1Query("SELECT name FROM pragma_table_info('browser_extensions')", 'schema-extension-columns')
  const extensionColumnNames = extensionColumns.rows.map(r => String(r.name ?? ''))

  if (!migration.ok)
    throw new Error('D1 迁移失败，停止演练（避免在坏库上继续）。')

  const schemaOk = migration.ok
    && tableNames.includes('browser_extensions')
    && tableNames.includes('proxy_profiles')
    && browserColumnNames.includes('proxy_profile_id')
    && extensionColumnNames.includes('permissions_json')
    && extensionColumnNames.includes('risk_flags_json')
  steps.push({
    id: '01d',
    title: '迁移结构校验（新表/新列/0012 清理）',
    ok: schemaOk,
    durationMs: 0,
    log: rel(join(evidenceDir, '01b-schema-tables.log')),
    note: `tables=${tableNames.join(',')}`,
  })
  console.log(`[01d] ${schemaOk ? 'OK  ' : 'FAIL'} 结构校验 tables=${tableNames.join(',')}`)
  if (!schemaOk)
    throw new Error('迁移结构校验失败，停止演练。')

  // -------------------------------------------------------------------------
  // 2. 本地 API Worker
  // -------------------------------------------------------------------------
  apiLogStream = createWriteStream(join(evidenceDir, '02-api.log'), { flags: 'w' })
  apiLogStream.write(`# wrangler dev ${apiBaseUrl} (persist ${persistTo})\n`)
  apiChild = spawn(resolveBin('apps/api', 'wrangler'), [
    'dev',
    '--local',
    '--ip', '127.0.0.1',
    '--port', String(port),
    '--persist-to', persistTo,
    '--var', 'ENVIRONMENT:local',
  ], {
    cwd: apiCwd,
    env: envBase,
    detached: !isWin,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  apiChild.stdout.pipe(apiLogStream)
  apiChild.stderr.pipe(apiLogStream)
  apiChild.once('exit', (code, signal) => {
    apiChildExited = true
    apiExitInfo = `code=${code} signal=${signal}`
  })

  const health = await waitForHealth()
  writeFileSync(join(evidenceDir, '02-api-health.json'), `${JSON.stringify(health, null, 2)}\n`, 'utf8')
  steps.push({
    id: '02',
    title: '本地 API Worker 启动（隔离 D1/R2）',
    ok: true,
    durationMs: 0,
    log: rel(join(evidenceDir, '02-api.log')),
    note: `status=${health?.status ?? 'unknown'}`,
  })
  console.log(`[02] OK   API /health status=${health?.status ?? 'unknown'}`)

  // Admin 平台配置（本地：worker_proxy + 本地 R2 binding）
  const account = await ensureDefaultAccount()
  writeFileSync(join(evidenceDir, '03-admin-setup.json'), `${JSON.stringify(account, null, 2)}\n`, 'utf8')
  steps.push({
    id: '03',
    title: 'Admin 平台 R2 配置（本地 worker_proxy）',
    ok: true,
    durationMs: 0,
    log: rel(join(evidenceDir, '03-admin-setup.json')),
    note: `created=${account.created} useWorkerProxy=${account.useWorkerProxy}`,
  })
  console.log(`[03] OK   默认 R2 账户 created=${account.created} workerProxy=${account.useWorkerProxy}`)

  // -------------------------------------------------------------------------
  // 3. Worker bundle（dry-run，不部署）
  // -------------------------------------------------------------------------
  const bundleDir = join(evidenceDir, 'worker-dist')
  const bundle = runStep('04', 'Worker bundle（wrangler deploy --dry-run）', resolveBin('apps/api', 'wrangler'),
    ['deploy', '--dry-run', '--outdir', bundleDir],
    { cwd: apiCwd, timeout: 300_000, logName: 'worker-bundle' })
  const bundleEntry = join(bundleDir, 'index.js')
  const bundleOk = bundle.ok && existsSync(bundleEntry)
  steps.push({
    id: '04b',
    title: 'Worker bundle 产物存在',
    ok: bundleOk,
    durationMs: 0,
    log: rel(join(evidenceDir, '04-worker-bundle.log')),
    note: bundleOk ? `sha256=${sha256File(bundleEntry).slice(0, 16)}…` : 'missing index.js',
  })
  console.log(`[04b] ${bundleOk ? 'OK  ' : 'FAIL'} Worker bundle ${bundleOk ? sha256File(bundleEntry).slice(0, 16) : '(missing)'}`)

  // -------------------------------------------------------------------------
  // 4. Admin / Desktop 构建
  // -------------------------------------------------------------------------
  if (!skipBuild) {
    runStep('05', '构建 @mb-browser/shared', resolveBin('packages/shared', 'tsc'), ['-p', 'tsconfig.json'],
      { cwd: join(root, 'packages/shared'), timeout: 300_000, logName: 'build-shared' })
    runStep('05', '构建 @mb-browser/core', resolveBin('packages/core', 'tsc'), ['-p', 'tsconfig.json'],
      { cwd: join(root, 'packages/core'), timeout: 300_000, logName: 'build-core' })

    const adminBuild = runStep('06', 'Admin 构建（VITE_API_BASE_URL 注入）', resolveBin('apps/admin', 'vite'), ['build'], {
      cwd: adminCwd,
      timeout: 900_000,
      logName: 'build-admin',
      env: {
        VITE_API_BASE_URL: apiBaseUrl,
        VITE_PUBLIC_PATH: '/',
        VITE_ROUTER_HISTORY: 'hash',
        VITE_CDN: 'false',
        VITE_COMPRESSION: 'none',
        NODE_OPTIONS: '--max-old-space-size=8192',
      },
    })
    const adminIndex = join(adminCwd, 'dist/index.html')
    const adminFiles = walkFiles(join(adminCwd, 'dist'))
    const apiUrlInjected = adminFiles
      .filter(f => f.path.endsWith('.js'))
      .some(f => readFileSync(f.path, 'utf8').includes(apiBaseUrl))
    const adminOk = adminBuild.ok && existsSync(adminIndex) && apiUrlInjected && adminFiles.length > 0
    const adminBytes = adminFiles.reduce((sum, f) => sum + f.size, 0)
    steps.push({
      id: '06b',
      title: 'Admin 产物校验（index + API 地址注入）',
      ok: adminOk,
      durationMs: 0,
      log: rel(join(evidenceDir, '06-build-admin.log')),
      note: `files=${adminFiles.length} bytes=${adminBytes} apiUrlInjected=${apiUrlInjected}`,
    })
    console.log(`[06b] ${adminOk ? 'OK  ' : 'FAIL'} Admin 产物 files=${adminFiles.length} bytes=${adminBytes} apiUrlInjected=${apiUrlInjected}`)

    const desktopBuild = runStep('07', 'Desktop 构建（electron-vite，注入 staging API）', resolveBin('apps/desktop', 'electron-vite'), ['build'], {
      cwd: desktopCwd,
      timeout: 900_000,
      logName: 'build-desktop',
      // 关键：Desktop 的 API 地址是构建期注入；不传会回退 127.0.0.1:8787，
      // 跨端口 staging 演练会静默连到别的本地 API。
      env: { VITE_API_BASE_URL: apiBaseUrl },
    })
    const desktopMain = join(desktopCwd, 'out/main/index.js')
    const desktopRenderer = join(desktopCwd, 'out/renderer/index.html')
    const preloadDir = join(desktopCwd, 'out/preload')
    const desktopBundleText = existsSync(desktopMain) ? readFileSync(desktopMain, 'utf8') : ''
    const desktopApiInjected = desktopBundleText.includes(apiBaseUrl)
    const desktopOk = desktopBuild.ok && existsSync(desktopMain) && existsSync(desktopRenderer)
      && existsSync(preloadDir) && walkFiles(preloadDir).length > 0 && desktopApiInjected
    steps.push({
      id: '07b',
      title: 'Desktop 产物校验（main/preload/renderer + API 注入）',
      ok: desktopOk,
      durationMs: 0,
      log: rel(join(evidenceDir, '07-build-desktop.log')),
      note: desktopOk ? `mainSha256=${sha256File(desktopMain).slice(0, 16)}… apiUrlInjected=${desktopApiInjected}` : `missing out/* or apiUrlInjected=${desktopApiInjected}`,
    })
    console.log(`[07b] ${desktopOk ? 'OK  ' : 'FAIL'} Desktop 产物 ${desktopOk ? sha256File(desktopMain).slice(0, 16) : '(missing)'} apiUrlInjected=${desktopApiInjected}`)

    runNode('07c', '供应链 lock 校验（check:binaries）', join(desktopCwd, 'scripts/check-binaries.mjs'), [], {
      cwd: desktopCwd,
      timeout: 300_000,
      logName: 'check-binaries',
    })

    // 构建会写 shared/core dist；确认 wrangler dev 仍健康
    await waitForHealth(60_000)
  }
  else {
    console.log('[05-07] skip-build，跳过 shared/core/admin/desktop 构建')
  }

  // -------------------------------------------------------------------------
  // 5. 完整路径 E2E（扩展 + 代理 + 出口/geo + Stop）
  // -------------------------------------------------------------------------
  if (!skipE2e) {
    const shimDir = join(evidenceDir, 'bin')
    mkdirSync(shimDir, { recursive: true })
    const shimPath = join(shimDir, isWin ? 'pnpm.cmd' : 'pnpm')
    // Playwright global-setup 会调用 `pnpm migrate:local`；迁移已在 01 显式执行，
    // 这里只做个可审计的 no-op，避免覆盖/争用主 .wrangler。
    if (isWin) {
      writeFileSync(shimPath, [
        '@echo off',
        'if "%1"=="migrate:local" (',
        '  echo [staging-drill] migrations already applied to isolated persist dir; skip pnpm migrate:local',
        '  exit /b 0',
        ')',
        'echo [staging-drill] unexpected pnpm invocation: %* 1>&2',
        'exit /b 1',
        '',
      ].join('\r\n'), 'utf8')
    }
    else {
      writeFileSync(shimPath, [
        '#!/bin/sh',
        'if [ "$1" = "migrate:local" ]; then',
        '  echo "[staging-drill] migrations already applied to isolated persist dir; skip pnpm migrate:local"',
        '  exit 0',
        'fi',
        'echo "[staging-drill] unexpected pnpm invocation: $*" >&2',
        'exit 1',
        '',
      ].join('\n'), 'utf8')
      chmodSync(shimPath, 0o755)
    }

    const e2eEnv = {
      ...envBase,
      PATH: [shimDir, dirname(process.execPath), process.env.PATH ?? ''].join(delimiter),
      E2E_API_URL: apiBaseUrl,
      E2E_SKIP_BUILD: '1',
      E2E_PROXY_NODE_JSON: nodeJson,
      E2E_PROXY_EXPECT_COUNTRY: expectCountry,
      E2E_PROXY_EXPECT_TIMEZONE: expectTimezone,
      E2E_PROXY_EXPECT_LOCALE: expectLocale,
    }
    if (expectIp)
      e2eEnv.E2E_PROXY_EXPECT_IP = expectIp

    const e2e = runStep('08', '完整路径 E2E（扩展+代理+geo+Stop）', resolveBin('apps/desktop', 'playwright'),
      ['test', 'e2e/proxy-profile-real-node.spec.ts', '--reporter=list'],
      { cwd: desktopCwd, timeout: 900_000, logName: 'e2e', env: e2eEnv })

    const e2eOutput = `${e2e.stdout}\n${e2e.stderr}`
    const passed = /\b1 passed\b/.test(e2eOutput)
    const skipped = /\b1 skipped\b/.test(e2eOutput)
    steps.push({
      id: '08b',
      title: 'E2E 结果解析（1 passed，非 skipped）',
      ok: e2e.ok && passed && !skipped,
      durationMs: 0,
      log: rel(join(evidenceDir, '08-e2e.log')),
      note: passed ? '1 passed' : skipped ? '1 skipped（节点缺失）' : 'no pass marker',
    })
    console.log(`[08b] ${e2e.ok && passed && !skipped ? 'OK  ' : 'FAIL'} E2E ${passed ? '1 passed' : skipped ? '1 skipped' : 'no pass marker'}`)
  }

  // -------------------------------------------------------------------------
  // 6. 旧客户端 / 新 API 兼容性
  // -------------------------------------------------------------------------
  let compat = null
  if (!skipCompat) {
    const compatJson = join(evidenceDir, '09-compat.json')
    const compatRun = runNode('09', '旧客户端/新 API 兼容性检查', join(root, 'scripts/staging-api-compat-check.mjs'),
      ['--api-base-url', apiBaseUrl, '--json-out', compatJson],
      { cwd: root, timeout: 180_000, logName: 'compat' })
    if (existsSync(compatJson)) {
      try {
        compat = JSON.parse(readFileSync(compatJson, 'utf8'))
      }
      catch {
        compat = null
      }
    }
    steps.push({
      id: '09b',
      title: '兼容性检查汇总',
      ok: compatRun.ok && compat?.summary?.failed === 0,
      durationMs: 0,
      log: rel(join(evidenceDir, '09-compat.log')),
      note: compat ? `${compat.summary.passed}/${compat.summary.total} passed` : 'no compat json',
    })
    console.log(`[09b] ${compatRun.ok && compat?.summary?.failed === 0 ? 'OK  ' : 'FAIL'} 兼容性 ${compat ? `${compat.summary.passed}/${compat.summary.total}` : 'no result'}`)
  }

  // -------------------------------------------------------------------------
  // 7. 回滚步骤核查（本地不部署，不能执行真实 rollback）
  // -------------------------------------------------------------------------
  const rollbackChecks = {}
  const rollbackHelp = runStep('10', 'wrangler rollback --help', resolveBin('apps/api', 'wrangler'), ['rollback', '--help'],
    { cwd: apiCwd, timeout: 60_000, logName: 'rollback-help' })
  rollbackChecks.workerRollbackHelpOk = rollbackHelp.ok
  const pagesHelp = runStep('10', 'wrangler pages deployment --help', resolveBin('apps/api', 'wrangler'), ['pages', 'deployment', '--help'],
    { cwd: apiCwd, timeout: 60_000, logName: 'pages-deployment-help' })
  rollbackChecks.pagesDeploymentHelpOk = pagesHelp.ok
  const deploymentsHelp = runStep('10', 'wrangler deployments --help', resolveBin('apps/api', 'wrangler'), ['deployments', '--help'],
    { cwd: apiCwd, timeout: 60_000, logName: 'deployments-help' })
  rollbackChecks.deploymentsHelpOk = deploymentsHelp.ok

  const migrationFiles = readdirSync(join(apiCwd, 'migrations')).filter(n => n.endsWith('.sql')).sort()
  rollbackChecks.migrationFiles = migrationFiles
  rollbackChecks.downMigrations = migrationFiles.filter(n => /down|rollback|revert/i.test(n))
  rollbackChecks.d1ForwardOnly = rollbackChecks.downMigrations.length === 0
  rollbackChecks.localWorkerRollbackExecuted = false
  rollbackChecks.localWorkerRollbackReason = '本地 Worker 未部署到 Cloudflare，无 deployment id 可回滚；只验证命令与顺序，不伪造生产回滚。'
  writeFileSync(join(evidenceDir, '10-rollback-checks.json'), `${JSON.stringify(rollbackChecks, null, 2)}\n`, 'utf8')
  steps.push({
    id: '10b',
    title: '回滚步骤/只向前迁移核查',
    ok: rollbackChecks.workerRollbackHelpOk && rollbackChecks.pagesDeploymentHelpOk
      && rollbackChecks.deploymentsHelpOk && rollbackChecks.d1ForwardOnly,
    durationMs: 0,
    log: rel(join(evidenceDir, '10-rollback-checks.json')),
    note: `downMigrations=${rollbackChecks.downMigrations.length}`,
  })
  console.log(`[10b] ${rollbackChecks.workerRollbackHelpOk && rollbackChecks.d1ForwardOnly ? 'OK  ' : 'FAIL'} 回滚命令可查；down migrations=${rollbackChecks.downMigrations.length}`)

  // -------------------------------------------------------------------------
  // 8. 清理与残留检查
  // -------------------------------------------------------------------------
  if (keepApi) {
    console.log(`[11] keep-api：API 仍在 ${apiBaseUrl}（pid=${apiChild?.pid ?? '?'}）`)
  }
  else if (apiChild && !apiChildExited) {
    killProcessGroup(apiChild.pid)
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline && !(await portIsClosed()))
      await new Promise(r => setTimeout(r, 500))
    if (!(await portIsClosed()) && isPidAlive(apiChild.pid)) {
      if (!isWin) {
        try {
          process.kill(-apiChild.pid, 'SIGKILL')
        }
        catch {
          try {
            process.kill(apiChild.pid, 'SIGKILL')
          }
          catch {}
        }
      }
    }
  }
  await new Promise(r => setTimeout(r, 1_000))

  const afterMihomo = matchingProcesses(['vendor/proxy-core/mihomo'])
  const afterElectron = matchingProcesses(['node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'])
  const afterApi = matchingProcesses([persistTo])
  const newMihomo = afterMihomo.filter(p => !pidSet(baselineMihomo).has(p.pid))
  const newElectron = afterElectron.filter(p => !pidSet(baselineElectron).has(p.pid))
  const portClosed = await portIsClosed()

  // 只清理本次 fixture / persist 目录明确相关的残留
  let runtimeFixture = null
  const runtimePath = join(desktopCwd, 'e2e/.runtime.json')
  if (existsSync(runtimePath)) {
    try {
      runtimeFixture = JSON.parse(readFileSync(runtimePath, 'utf8')).fixtureDir ?? null
    }
    catch {}
  }
  const mustKill = [...newMihomo, ...afterApi].filter(p =>
    (runtimeFixture && p.command.includes(runtimeFixture)) || p.command.includes(persistTo))
  for (const proc of mustKill) {
    try {
      process.kill(proc.pid, 'SIGTERM')
      console.log(`[11] 清理残留 pid=${proc.pid}`)
    }
    catch {}
  }

  cleanupReport = {
    apiPortClosed: portClosed,
    apiProcessesWithPersist: afterApi.length,
    leftoverMihomo: newMihomo.map(p => p.pid),
    leftoverElectron: newElectron.map(p => p.pid),
    baselineMihomo: baselineMihomo.map(p => p.pid),
    baselineElectron: baselineElectron.map(p => p.pid),
    runtimeFixture,
    killedResidual: mustKill.map(p => p.pid),
  }
  writeFileSync(join(evidenceDir, '11-cleanup.json'), `${JSON.stringify(cleanupReport, null, 2)}\n`, 'utf8')
  steps.push({
    id: '11',
    title: '清理 API/Electron/mihomo 并检查端口',
    ok: portClosed && afterApi.length === 0 && newMihomo.length === 0 && newElectron.length === 0,
    durationMs: 0,
    log: rel(join(evidenceDir, '11-cleanup.json')),
    note: `portClosed=${portClosed} newMihomo=${newMihomo.length} newElectron=${newElectron.length} apiProcs=${afterApi.length}`,
  })
  console.log(`[11] ${portClosed && afterApi.length === 0 && newMihomo.length === 0 ? 'OK  ' : 'FAIL'} 清理 portClosed=${portClosed} newMihomo=${newMihomo.length} newElectron=${newElectron.length}`)

  // -------------------------------------------------------------------------
  // 9. 汇总
  // -------------------------------------------------------------------------
  const failed = steps.filter(s => !s.ok)
  const summaryExtras = {
    'E2E': skipE2e ? 'skipped by flag' : '见 08-e2e.log',
    '兼容性结果': compat ? `${compat.summary.passed}/${compat.summary.total} passed, failed=${compat.summary.failed}` : '未运行',
    '回滚结论': rollbackChecks,
    '清理': cleanupReport,
    '限制': [
      '本地 wrangler dev 不是已部署 Worker：无法执行真实 `wrangler rollback` / Pages 版本回退。',
      'Admin 以 VITE_API_BASE_URL 直连本地 Worker 构建；生产 Pages Functions 同源代理需在 Cloudflare Pages 上单独冒烟。',
      '完整路径 E2E 使用 test-results/ 下本地忽略节点；未验证生产节点 SLA。',
      '未部署、未 push、未使用生产 Cloudflare 凭证。',
    ],
  }
  writeFileSync(join(evidenceDir, 'SUMMARY.md'), buildSummary(summaryExtras), 'utf8')
  summaryWritten = true

  console.log('\n=== staging release drill summary ===')
  for (const step of steps)
    console.log(`${step.ok ? 'PASS' : 'FAIL'}  ${step.id}  ${step.title}`)
  console.log(`evidence: ${evidenceDir}`)
  if (failed.length > 0) {
    console.error(`\n${failed.length} step(s) failed`)
    process.exitCode = 1
  }
}
catch (err) {
  console.error(`drill crashed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
  process.exitCode = 2
}
finally {
  if (!keepApi && apiChild && !apiChildExited) {
    killProcessGroup(apiChild.pid)
    await new Promise(r => setTimeout(r, 2_000))
    if (!(await portIsClosed()) && !isWin) {
      try {
        process.kill(-apiChild.pid, 'SIGKILL')
      }
      catch {}
    }
  }
  apiLogStream?.end()
  if (!summaryWritten) {
    try {
      writeFileSync(join(evidenceDir, 'SUMMARY.md'), buildSummary({
        '清理': cleanupReport ?? { note: '演练未完成；API 已在 finally 中清理，见 02-api.log' },
      }), 'utf8')
    }
    catch {}
  }
}