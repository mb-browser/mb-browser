#!/usr/bin/env node
/**
 * Cross-platform native E2E matrix.
 *
 * Runs the six single-node Desktop specs natively on the current machine ("local") and on
 * any configured SSH nodes. Works on Windows, macOS and Linux; no PowerShell dependency.
 *
 * Usage:
 *   node scripts/e2e-native-matrix.mjs
 *   node scripts/e2e-native-matrix.mjs --node local
 *   node scripts/e2e-native-matrix.mjs --node ubuntu --skip-sync
 *   node scripts/e2e-native-matrix.mjs --spec e2e/browser-metadata.spec.ts
 *   node scripts/e2e-native-matrix.mjs --parallel
 *   node scripts/e2e-native-matrix.mjs --parallel --jobs 2
 *   node scripts/e2e-native-matrix.mjs --dry-run
 *   node scripts/e2e-native-matrix.mjs --config ./my-config.json
 *   node scripts/e2e-native-matrix.mjs --geo-mode manual
 *   node scripts/e2e-native-matrix.mjs --geo-mode default   # keep the server default (auto_lookup)
 *
 * Every node gets a precheck before install (Node >= engines.node, pnpm, vendor/proxy-core
 * kernel) and a postcheck before the specs (electron/dist populated). Failures are reported
 * as `::e2e-precheck::<code>::<hint>` with the fix command, instead of a business-level timeout.
 * New browsers get E2E_GEO_MODE (default `manual` with Etc/UTC + en-US: the only geo mode that
 * touches no network at all). `cloakbrowser_geoip` is not an offline option - it downloads the
 * ~70MB GeoLite2-City.mmdb on first use and calls ipify/checkip/ifconfig to learn the egress IP.
 */
import { spawn } from 'node:child_process'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { networkInterfaces, hostname, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const desktopRoot = join(repoRoot, 'apps/desktop')
const configPath = join(desktopRoot, 'e2e/e2e.config.local.json')

const DEFAULT_SPECS = [
  'e2e/browser-batch.spec.ts',
  'e2e/browser-config.spec.ts',
  'e2e/browser-metadata.spec.ts',
  'e2e/browser-sync.spec.ts',
  'e2e/browser-takeover.spec.ts',
  'e2e/sync-conflict.spec.ts',
]

const isWin = process.platform === 'win32'
const sshBin = isWin && existsSync('C:\\Windows\\System32\\OpenSSH\\ssh.exe')
  ? 'C:\\Windows\\System32\\OpenSSH\\ssh.exe'
  : 'ssh'
const tarBin = isWin && existsSync('C:\\Windows\\System32\\tar.exe')
  ? 'C:\\Windows\\System32\\tar.exe'
  : 'tar'

function parseArgs(argv) {
  const options = {
    nodes: [],
    specs: [],
    skipSync: false,
    skipInstall: false,
    skipBuild: false,
    dryRun: false,
    strict: false,
    parallel: false,
    jobs: 1,
    config: null,
    geoMode: 'manual',
    printRemoteScript: null,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const readValue = () => {
      const value = argv[i + 1]
      if (!value || value.startsWith('--'))
        throw new Error(`Missing value for ${arg}`)
      i += 1
      return value
    }
    if (arg === '--node')
      options.nodes.push(...readValue().split(',').map(item => item.trim()).filter(Boolean))
    else if (arg.startsWith('--node='))
      options.nodes.push(...arg.slice(7).split(',').map(item => item.trim()).filter(Boolean))
    else if (arg === '--spec')
      options.specs.push(...readValue().split(',').map(item => item.trim()).filter(Boolean))
    else if (arg.startsWith('--spec='))
      options.specs.push(...arg.slice(7).split(',').map(item => item.trim()).filter(Boolean))
    else if (arg === '--config')
      options.config = readValue()
    else if (arg.startsWith('--config='))
      options.config = arg.slice(9)
    else if (arg === '--print-remote-script')
      options.printRemoteScript = readValue()
    else if (arg.startsWith('--print-remote-script='))
      options.printRemoteScript = arg.slice(21)
    else if (arg === '--geo-mode')
      options.geoMode = readValue()
    else if (arg.startsWith('--geo-mode='))
      options.geoMode = arg.slice(11)
    else if (arg === '--skip-sync')
      options.skipSync = true
    else if (arg === '--skip-install')
      options.skipInstall = true
    else if (arg === '--skip-build')
      options.skipBuild = true
    else if (arg === '--dry-run')
      options.dryRun = true
    else if (arg === '--strict')
      options.strict = true
    else if (arg === '--parallel')
      options.parallel = true
    else if (arg === '--jobs') {
      const value = Number.parseInt(readValue(), 10)
      if (!Number.isInteger(value) || value < 1)
        throw new Error('--jobs must be a positive integer')
      options.jobs = value
    }
    else if (arg.startsWith('--jobs=')) {
      const value = Number.parseInt(arg.slice(7), 10)
      if (!Number.isInteger(value) || value < 1)
        throw new Error('--jobs must be a positive integer')
      options.jobs = value
    }
    else if (arg === '--help' || arg === '-h') {
      console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0])
      process.exit(0)
    }
    else
      throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

function quoteSh(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function loadConfig() {
  const path = options.config ? resolve(options.config) : configPath
  if (!existsSync(path))
    return { nodes: {}, local: {} }
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  if (!parsed?.nodes || typeof parsed.nodes !== 'object')
    throw new Error(`Invalid E2E config (missing "nodes"): ${path}`)
  return parsed
}

/** engines.node 形如 ">=22.23"，取首个数字下限用于节点前置自检。 */
function requiredNodeFloor() {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
  const declared = String(pkg?.engines?.node ?? '')
  const match = declared.match(/(\d+)\.(\d+)/)
  if (!match)
    throw new Error(`cannot parse engines.node: "${declared}"`)
  return { major: Number(match[1]), minor: Number(match[2]), declared }
}

const NODE_FLOOR = requiredNodeFloor()

function nodeVersionTooOld(version) {
  const match = String(version).match(/(\d+)\.(\d+)\./)
  if (!match)
    return true
  const major = Number(match[1])
  const minor = Number(match[2])
  return major < NODE_FLOOR.major || (major === NODE_FLOOR.major && minor < NODE_FLOOR.minor)
}

/** 开发态内核位置：vendor/proxy-core/{mihomo[.exe], <platform>-<arch>/mihomo[.exe]}。 */
function findProxyCore(repo = repoRoot) {
  const root = join(repo, 'apps', 'desktop', 'vendor', 'proxy-core')
  if (!existsSync(root))
    return null
  const names = ['mihomo', 'mihomo.exe']
  for (const name of names) {
    const direct = join(root, name)
    if (existsSync(direct))
      return direct
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory())
      continue
    for (const name of names) {
      const candidate = join(root, entry.name, name)
      if (existsSync(candidate))
        return candidate
    }
  }
  return null
}

/** electron 的 dist 目录（pnpm 与 npm 两种布局）；空目录视为未安装内核。 */
function findElectronDist(repo = repoRoot) {
  const candidates = []
  const pnpmDir = join(repo, 'node_modules', '.pnpm')
  if (existsSync(pnpmDir)) {
    for (const entry of readdirSync(pnpmDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('electron@'))
        candidates.push(join(pnpmDir, entry.name, 'node_modules', 'electron', 'dist'))
    }
  }
  const desktopPnpm = join(repo, 'apps', 'desktop', 'node_modules', '.pnpm')
  if (existsSync(desktopPnpm)) {
    for (const entry of readdirSync(desktopPnpm, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('electron@'))
        candidates.push(join(desktopPnpm, entry.name, 'node_modules', 'electron', 'dist'))
    }
  }
  candidates.push(
    join(repo, 'apps', 'desktop', 'node_modules', 'electron', 'dist'),
    join(repo, 'node_modules', 'electron', 'dist'),
  )
  for (const dir of candidates) {
    if (!existsSync(dir))
      continue
    if (['electron', 'electron.exe', 'Electron.app'].some(name => existsSync(join(dir, name))))
      return dir
  }
  return null
}

function localAddresses() {
  const values = new Set(['127.0.0.1', 'localhost', '::1', hostname()])
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? [])
      values.add(entry.address)
  }
  return values
}

function sshHost(sshTarget) {
  const at = sshTarget.lastIndexOf('@')
  return (at >= 0 ? sshTarget.slice(at + 1) : sshTarget).split(':')[0]
}

function isLocalSsh(sshTarget) {
  return localAddresses().has(sshHost(sshTarget))
}

function sshArgs(cfg, command) {
  const args = []
  if (cfg.sshKey)
    args.push('-i', cfg.sshKey)
  args.push(
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=10',
    cfg.ssh,
    command,
  )
  return args
}

function openLog(path) {
  if (!path)
    return null
  return createWriteStream(path, { flags: 'w' })
}

/**
 * Run a command, stream output to the console and an optional log file.
 * Resolves with the exit code; rejects only on spawn errors.
 */
function run(file, args, options = {}) {
  const {
    logPath,
    input,
    inputFile,
    env,
    shell = false,
    timeoutMs = 0,
    quiet = false,
  } = options
  if (options.dryRun) {
    console.log(`>> ${file} ${args.join(' ')}`)
    return Promise.resolve(0)
  }

  const log = openLog(logPath)
  return new Promise((resolvePromise, reject) => {
    const child = spawn(file, args, {
      cwd: repoRoot,
      env: env ?? process.env,
      shell,
      stdio: [input !== undefined || inputFile ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })
    let settled = false
    let timer
    const finish = (code, error) => {
      if (settled)
        return
      settled = true
      if (timer)
        clearTimeout(timer)
      log?.end()
      if (error)
        reject(error)
      else
        resolvePromise(code)
    }

    child.stdout.on('data', (chunk) => {
      if (!quiet)
        process.stdout.write(chunk)
      log?.write(chunk)
    })
    child.stderr.on('data', (chunk) => {
      if (!quiet)
        process.stderr.write(chunk)
      log?.write(chunk)
    })
    child.on('error', error => finish(-1, error))
    child.on('close', code => finish(code ?? -1))

    if (timeoutMs) {
      timer = setTimeout(() => {
        child.kill()
        finish(-1, new Error(`command timed out: ${file} ${args.join(' ')}`))
      }, timeoutMs)
    }

    if (inputFile)
      createReadStream(inputFile).pipe(child.stdin)
    else if (input !== undefined)
      child.stdin.end(input)
    else
      child.stdin?.end()
  })
}

async function ssh(cfg, command, sshOptions = {}) {
  return run(sshBin, sshArgs(cfg, command), { quiet: options.quiet, ...sshOptions })
}

async function isReachable(cfg) {
  try {
    const code = await run(sshBin, sshArgs(cfg, 'true'), {
      quiet: true,
      timeoutMs: 8_000,
      logPath: null,
    })
    return code === 0
  }
  catch {
    return false
  }
}

async function detectRemoteOs(cfg) {
  if (options.dryRun)
    return cfg.os === 'darwin' ? 'Darwin' : 'Linux'
  const output = await capture(sshBin, sshArgs(cfg, 'uname -s'))
  return output.trim()
}

function capture(file, args, timeoutMs = 10_000) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(file, args, { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`command timed out: ${file} ${args.join(' ')}`))
    }, timeoutMs)
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0)
        resolvePromise(stdout)
      else
        reject(new Error(`command failed (${code}): ${stderr.trim() || file}`))
    })
  })
}

/**
 * 节点前置自检。远端缺 Node 版本、pnpm、代理内核或 electron 内核时，
 * 用例会在业务断言处超时；这里提前用 `::e2e-precheck::<code>::<hint>` 点名。
 */
function remoteCheckFunctions() {
  const { major, minor, declared } = NODE_FLOOR
  return [
    'precheck() {',
    '  failed=0',
    '  if command -v node >/dev/null 2>&1; then',
    '    ver=$(node -v 2>/dev/null | sed "s/^v//")',
    '    maj=$(echo "$ver" | cut -d. -f1)',
    '    min=$(echo "$ver" | cut -d. -f2)',
    `    if [ "\${maj:-0}" -lt ${major} ] || { [ "\${maj:-0}" -eq ${major} ] && [ "\${min:-0}" -lt ${minor} ]; }; then`,
    `      echo "::e2e-precheck::node-too-old::v\${ver} < ${declared}; point pathPrepend at a newer Node"`,
    '      failed=1',
    '    fi',
    '  else',
    '    echo "::e2e-precheck::missing-node::no node on PATH; check pathPrepend"',
    '    failed=1',
    '  fi',
    '  if ! command -v pnpm >/dev/null 2>&1; then',
    '    echo "::e2e-precheck::missing-pnpm::no pnpm on PATH; check pathPrepend"',
    '    failed=1',
    '  fi',
    '  kernel=""',
    '  for candidate in apps/desktop/vendor/proxy-core/mihomo apps/desktop/vendor/proxy-core/mihomo.exe apps/desktop/vendor/proxy-core/*/mihomo apps/desktop/vendor/proxy-core/*/mihomo.exe; do',
    '    if [ -e "$candidate" ]; then kernel="$candidate"; break; fi',
    '  done',
    '  if [ -z "$kernel" ]; then',
    '    echo "::e2e-precheck::missing-proxy-core::no vendor/proxy-core kernel; run: node scripts/fetch-proxy-core.mjs"',
    '    failed=1',
    '  fi',
    '  if [ "$failed" -ne 0 ]; then exit 3; fi',
    '}',
    'postcheck() {',
    '  found=""',
    '  for dir in node_modules/.pnpm/electron@*/node_modules/electron/dist apps/desktop/node_modules/.pnpm/electron@*/node_modules/electron/dist apps/desktop/node_modules/electron/dist node_modules/electron/dist; do',
    '    if [ -e "$dir/electron" ] || [ -e "$dir/electron.exe" ] || [ -e "$dir/Electron.app" ]; then found="$dir"; break; fi',
    '  done',
    '  if [ -z "$found" ]; then',
    '    echo "::e2e-precheck::missing-electron-dist::electron/dist is empty; run: cd apps/desktop && node node_modules/electron/install.js"',
    '    exit 3',
    '  fi',
    '}',
  ].join('\n')
}

/** 本机（local 节点）install 前自检：Node 版本与代理内核（install 不会补这两项）。 */
function checkLocalPrerequisites() {
  const problems = []
  if (nodeVersionTooOld(process.versions.node))
    problems.push(`node-too-old::v${process.versions.node} < ${NODE_FLOOR.declared}; this machine must run a newer Node`)
  if (!findProxyCore())
    problems.push('missing-proxy-core::no vendor/proxy-core kernel; run: node scripts/fetch-proxy-core.mjs')
  return problems
}

/** 本机（local 节点）install/build 之后自检：electron 的 dist 可能被跳过的 postinstall 留空。 */
function checkLocalRuntime() {
  if (findElectronDist())
    return []
  return ['missing-electron-dist::electron/dist is empty; run: pnpm --filter @mb-browser/desktop exec node node_modules/electron/install.js']
}

function buildRemoteScript(os, cfg, specs, options, nodeName) {
  const lines = ['#!/bin/sh', 'set -e']
  if (cfg.pathPrepend)
    lines.push(`export PATH=${quoteSh(cfg.pathPrepend)}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`)
  lines.push(`cd ${quoteSh(cfg.repoPath)}`)
  lines.push(remoteCheckFunctions())
  lines.push('precheck')

  if (!options.skipInstall)
    lines.push('pnpm install --frozen-lockfile')
  if (!options.skipBuild) {
    lines.push('pnpm --filter @mb-browser/shared build')
    lines.push('pnpm --filter @mb-browser/core build')
    lines.push('pnpm --filter @mb-browser/desktop build')
  }
  lines.push('postcheck')

  if (os === 'Linux') {
    // Playwright physical clicks are unreliable on Wayland; prefer XWayland when available.
    lines.push('if [ -S /tmp/.X11-unix/X0 ]; then')
    lines.push('  export DISPLAY=:0')
    lines.push('  auth=$(ls /run/user/$(id -u)/.mutter-Xwaylandauth.* 2>/dev/null | head -1)')
    lines.push('  if [ -n "$auth" ]; then export XAUTHORITY="$auth"; fi')
    lines.push('  export E2E_DESKTOP_OZONE_PLATFORM=x11')
    lines.push('fi')
    if (cfg.noSandbox)
      lines.push('export E2E_DESKTOP_NO_SANDBOX=1')
  }

  lines.push('export E2E_SKIP_BUILD=1')
  if (options.geoMode && options.geoMode !== 'default')
    lines.push(`export E2E_GEO_MODE=${quoteSh(options.geoMode)}`)
  lines.push('cleanup_api() {')
  // macOS ships a different `fuser` (no -k); prefer lsof there. Linux may only have fuser.
  lines.push('  if command -v lsof >/dev/null 2>&1; then')
  lines.push('    pids=$(lsof -ti tcp:8787 2>/dev/null || true)')
  lines.push('    if [ -n "$pids" ]; then kill -9 $pids 2>/dev/null || true; fi')
  lines.push('  elif command -v fuser >/dev/null 2>&1; then')
  lines.push('    fuser -k 8787/tcp 2>/dev/null || true')
  lines.push('  fi')
  lines.push('}')
  lines.push('trap cleanup_api EXIT')
  lines.push('cleanup_api')

  const remoteDesktop = `${cfg.repoPath.replace(/\/+$/, '')}/apps/desktop`
  lines.push(`cd ${quoteSh(remoteDesktop)}`)
  lines.push(`pnpm test:e2e -- ${specs.map(quoteSh).join(' ')}`)
  return `${lines.join('\n')}\n`
}

function localEnv(localCfg) {
  const env = { ...process.env, E2E_SKIP_BUILD: '1' }
  if (options.geoMode && options.geoMode !== 'default')
    env.E2E_GEO_MODE = options.geoMode
  if (process.platform === 'linux') {
    if (existsSync('/tmp/.X11-unix/X0')) {
      env.DISPLAY = env.DISPLAY || ':0'
      const runtimeDir = `/run/user/${process.getuid?.() ?? 1000}`
      try {
        const auth = readdirSync(runtimeDir).find(name => name.startsWith('.mutter-Xwaylandauth.'))
        if (auth && !env.XAUTHORITY)
          env.XAUTHORITY = join(runtimeDir, auth)
      }
      catch {
        // 无 XWayland auth，继续用现有会话
      }
      env.E2E_DESKTOP_OZONE_PLATFORM = env.E2E_DESKTOP_OZONE_PLATFORM || 'x11'
    }
  }
  if (localCfg?.noSandbox)
    env.E2E_DESKTOP_NO_SANDBOX = '1'
  return env
}

/**
 * 返回 `{ code, problems }`：problems 仅在本地自检失败时非空，
 * 随结果返回而非写全局，--parallel 下各节点互不串扰。
 */
async function runLocal(nodeName, specs, options, localCfg) {
  // 与远端同一套自检：本地缺内核/electron dist 时同样在用例超时前点名。
  if (!options.dryRun) {
    const problems = checkLocalPrerequisites()
    if (problems.length > 0) {
      for (const problem of problems)
        console.error(`[${nodeName}] ::e2e-precheck::${problem}`)
      return { code: 3, problems }
    }
  }
  if (!options.skipInstall) {
    const code = await run('pnpm', ['install', '--frozen-lockfile'], {
      dryRun: options.dryRun,
      quiet: options.quiet,
      shell: isWin,
      logPath: join(resultDir, `${nodeName}-install.log`),
    })
    if (code !== 0)
      return { code, problems: [] }
  }
  if (!options.skipBuild) {
    for (const filter of ['@mb-browser/shared', '@mb-browser/core', '@mb-browser/desktop']) {
      const code = await run('pnpm', ['--filter', filter, 'build'], {
        dryRun: options.dryRun,
        quiet: options.quiet,
        shell: isWin,
        logPath: join(resultDir, `${nodeName}-build-${filter.replace('@mb-browser/', '')}.log`),
      })
      if (code !== 0)
        return { code, problems: [] }
    }
  }
  const runtimeProblems = checkLocalRuntime()
  if (runtimeProblems.length > 0) {
    for (const problem of runtimeProblems)
      console.error(`[${nodeName}] ::e2e-precheck::${problem}`)
    return { code: 3, problems: runtimeProblems }
  }
  const code = await run('pnpm', ['test:e2e:desktop', '--', ...specs], {
    dryRun: options.dryRun,
    quiet: options.quiet,
    shell: isWin,
    env: localEnv(localCfg),
    logPath: join(resultDir, `${nodeName}.log`),
  })
  return { code, problems: [] }
}

async function ensureArchive(options) {
  // Parallel nodes share one archive; cache the in-flight promise so tar runs once.
  if (!archivePromise)
    archivePromise = createSourceArchive(options)
  return archivePromise
}

/**
 * 本机工具目录（编辑器 / Agent 配置等）只登记在 .git/info/exclude，不进仓库；源包同样排除它们。
 * 只取根目录语义：`foo/` 与 `foo` 都映射为 `--exclude=./foo`，跳过注释、空行与 `!` 反选。
 */
function localExcludeArgs() {
  const file = join(repoRoot, '.git', 'info', 'exclude')
  if (!existsSync(file))
    return []
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#') && !line.startsWith('!'))
    .map(line => line.replace(/^\/+/, '').replace(/\/+$/, ''))
    .filter(Boolean)
    .map(pattern => `--exclude=./${pattern}`)
}

async function createSourceArchive(options) {
  archivePath = join(tmpdir(), `mb-browser-src-${stamp}.tgz`)
  const args = [
    '-czf', archivePath,
    '--exclude=./node_modules', '--exclude=*/node_modules',
    '--exclude=./.git',
    '--exclude=*/out', '--exclude=*/dist', '--exclude=*/release',
    '--exclude=*/.wrangler', '--exclude=*/test-results', '--exclude=./test-results',
    '--exclude=*/playwright-report', '--exclude=./playwright-report',
    ...localExcludeArgs(),
    '--exclude=./.env', '--exclude=./.env.*', '--exclude=*/.dev.vars',
    '--exclude=./apps/desktop/e2e/e2e.config.local.json',
    '--exclude=*/.runtime.json',
    '-C', repoRoot, '.',
  ]
  const code = await run(tarBin, args, {
    dryRun: options.dryRun,
    quiet: options.quiet,
    logPath: join(resultDir, 'source-archive.log'),
  })
  if (code !== 0)
    throw new Error('source archive failed')
  return archivePath
}

async function runRemote(nodeName, cfg, specs, options) {
  if (!cfg.ssh || !cfg.repoPath)
    throw new Error(`node "${nodeName}" requires ssh and repoPath`)
  if (cfg.repoPath.startsWith('~/'))
    throw new Error(`node "${nodeName}": repoPath must be absolute`)

  if (!options.dryRun && !(await isReachable(cfg)))
    throw new Error(`unreachable: ${cfg.ssh}`)

  const os = await detectRemoteOs(cfg)
  if (!options.skipSync) {
    const archive = await ensureArchive(options)
    const remoteArchive = `/tmp/mb-browser-src-${stamp}.tgz`
    let code = await ssh(cfg, `cat > ${quoteSh(remoteArchive)}`, {
      dryRun: options.dryRun,
      inputFile: archive,
      logPath: join(resultDir, `${nodeName}-upload.log`),
    })
    if (code !== 0)
      throw new Error(`source upload failed (${code})`)
    const extract = [
      `mkdir -p ${quoteSh(cfg.repoPath)}`,
      `tar -xzf ${quoteSh(remoteArchive)} -C ${quoteSh(cfg.repoPath)}`,
      `rm -f ${quoteSh(remoteArchive)}`,
    ].join(' && ')
    code = await ssh(cfg, extract, {
      dryRun: options.dryRun,
      logPath: join(resultDir, `${nodeName}-extract.log`),
    })
    if (code !== 0)
      throw new Error(`source extract failed (${code})`)
  }

  const script = buildRemoteScript(os, cfg, specs, options, nodeName)
  const remoteScript = `/tmp/mb-browser-e2e-native-${nodeName}-${stamp}.sh`
  let code = await ssh(cfg, `cat > ${quoteSh(remoteScript)}`, {
    dryRun: options.dryRun,
    input: script,
    logPath: join(resultDir, `${nodeName}-script-upload.log`),
  })
  if (code !== 0)
    throw new Error(`remote script upload failed (${code})`)

  code = await ssh(cfg, `sh ${quoteSh(remoteScript)}; rc=$?; rm -f ${quoteSh(remoteScript)}; exit $rc`, {
    dryRun: options.dryRun,
    logPath: join(resultDir, `${nodeName}.log`),
  })
  return code
}

const options = parseArgs(process.argv.slice(2))
const config = loadConfig()
const specs = options.specs.length > 0 ? options.specs : DEFAULT_SPECS
const configuredNames = Object.keys(config.nodes ?? {})
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
const resultDir = join(repoRoot, 'test-results/e2e-native', stamp)
let archivePath = null
let archivePromise = null

/** 从节点日志里取第一条 `::e2e-precheck::<code>::<hint>`。 */
function readPrecheckLog(logPath) {
  try {
    const text = readFileSync(logPath, 'utf8')
    const match = text.match(/::e2e-precheck::([\w-]+)::([^\r\n]*)/)
    return match ? `${match[1]} — ${match[2].trim()}` : null
  }
  catch {
    return null
  }
}

async function executeNode(name) {
  if (name !== 'local' && !config.nodes?.[name])
    return { node: name, status: 'failed (not configured)', duration: '-', log: '' }

  const explicit = options.nodes.length > 0
  if (name !== 'local' && !explicit && !options.strict && !options.dryRun) {
    // Default matrix: an offline node should not block the other platforms.
    // --strict turns unreachable nodes into failures instead of skips.
    if (!(await isReachable(config.nodes[name]))) {
      console.warn(`[${name}] skipped: unreachable ${config.nodes[name].ssh}`)
      return { node: name, status: 'skipped (unreachable)', duration: '-', log: '' }
    }
  }

  const started = Date.now()
  let status = 'passed'
  try {
    // 本地自检问题随 runLocal 结果返回；远端只能从该节点日志里取 precheck 标记。
    const { code, problems } = name === 'local'
      ? await runLocal(name, specs, options, config.local)
      : { code: await runRemote(name, config.nodes[name], specs, options), problems: [] }
    const precheckDetail = problems.length > 0
      ? problems.join('; ')
      : code === 3 ? readPrecheckLog(join(resultDir, `${name}.log`)) : null
    if (precheckDetail) {
      status = `precheck failed: ${precheckDetail}`
    }
    else if (code !== 0) {
      status = `failed (${code})`
    }
  }
  catch (error) {
    status = `error: ${error instanceof Error ? error.message : String(error)}`
  }
  const seconds = Math.round((Date.now() - started) / 1000)
  const duration = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  console.log(`[${name}] ${status} (${duration})`)
  return {
    node: name,
    status,
    duration,
    log: join(resultDir, `${name}.log`),
  }
}

/** Run up to `limit` nodes concurrently, preserving the selected order in results. */
async function runLimited(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  const lane = async () => {
    while (true) {
      const index = next
      next += 1
      if (index >= items.length)
        return
      results[index] = await worker(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
  return results
}

async function main() {
  // 调试/验证用：打印某个节点的完整远端脚本（含 precheck/postcheck），不执行任何 ssh。
  if (options.printRemoteScript) {
    const name = options.printRemoteScript
    const cfg = config.nodes?.[name]
    if (!cfg)
      throw new Error(`unknown node "${name}". configured: ${configuredNames.join(', ') || '(none)'}`)
    process.stdout.write(buildRemoteScript(cfg.os ?? 'Linux', cfg, specs, options, name))
    return
  }

  mkdirSync(resultDir, { recursive: true })

  let selected
  if (options.nodes.length > 0) {
    const unknown = options.nodes.filter(name => name !== 'local' && !configuredNames.includes(name))
    if (unknown.length > 0)
      throw new Error(`unknown node(s): ${unknown.join(', ')}. configured: local, ${configuredNames.join(', ')}`)
    selected = options.nodes
  }
  else {
    // Default: current machine plus configured remotes that are not this machine itself.
    selected = ['local', ...configuredNames.filter(name => !isLocalSsh(config.nodes[name]?.ssh ?? ''))]
  }

  const jobs = options.jobs > 1 ? options.jobs : (options.parallel ? selected.length : 1)
  const effectiveJobs = Math.max(1, Math.min(jobs, selected.length))
  // Parallel output from several Electron suites is unreadable; keep full logs instead.
  options.quiet = effectiveJobs > 1

  console.log(`repo    ${repoRoot}`)
  console.log(`results ${resultDir}`)
  console.log(`nodes   ${selected.join(', ')}`)
  console.log(`mode    ${effectiveJobs > 1 ? `parallel (${effectiveJobs} jobs)` : 'serial'}`)

  const results = await runLimited(selected, effectiveJobs, executeNode)

  if (archivePath)
    rmSync(archivePath, { force: true })

  console.log('')
  console.table(results)
  // 自检失败（precheck failed）同样是失败：节点没跑起来，不能被当成「全部通过」或「全部跳过」
  const isFailure = status => status.startsWith('failed') || status.startsWith('error') || status.startsWith('precheck failed')
  const failed = results.filter(item => isFailure(item.status))
  const ran = results.filter(item => item.status === 'passed' || isFailure(item.status))
  if (failed.length > 0) {
    console.error(`FAILED: ${failed.map(item => item.node).join(', ')}`)
    process.exitCode = 1
  }
  else if (ran.length === 0) {
    console.error('No node executed (all skipped). Use --node to select a reachable node.')
    process.exitCode = 1
  }
  else {
    console.log('All executed native E2E nodes passed.')
  }
}

main().catch((error) => {
  if (archivePath)
    rmSync(archivePath, { force: true })
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
