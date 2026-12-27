import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = join(__dirname, '..')
const API_HEALTH_URL = 'http://127.0.0.1:8787/health'
const API_READY_TIMEOUT_MS = 90_000
const POLL_INTERVAL_MS = 500

/** @type {import('node:child_process').ChildProcess | null} */
let apiProcess = null
/** @type {import('node:child_process').ChildProcess | null} */
let desktopProcess = null
let startedApi = false
let shuttingDown = false

/**
 * 读 desktop `.env.development` 的 VITE_API_BASE_URL。
 * 指向非本机时只起壳，不拉本地 Worker（线上联调）。
 */
function readDesktopDevApiBaseUrl() {
  try {
    const text = readFileSync(join(root, 'apps/desktop/.env.development'), 'utf8')
    const match = text.match(/^\s*VITE_API_BASE_URL\s*=\s*(.+)\s*$/m)
    if (!match)
      return null
    return match[1].trim().replace(/^["']|["']$/g, '')
  }
  catch {
    return null
  }
}

function isLocalApiBaseUrl(url) {
  if (!url)
    return true
  try {
    const host = new URL(url).hostname
    return host === '127.0.0.1' || host === 'localhost' || host === '::1'
  }
  catch {
    return true
  }
}

/**
 * 必须是 mb-browser Worker：另一个本地 wrangler dev 也可能占 8787 并返回 HTML 200。
 * @returns {Promise<'ok' | 'wrong' | 'down'>}
 */
async function probeApi() {
  try {
    const response = await fetch(API_HEALTH_URL)
    const text = await response.text()
    let body
    try {
      body = JSON.parse(text)
    }
    catch {
      return 'wrong'
    }
    // public health：有 status；根路径探测备选 name
    if (body && typeof body === 'object' && (body.status === 'healthy' || body.status === 'degraded' || body.name === 'mb-browser-api'))
      return response.ok || body.status === 'degraded' ? 'ok' : 'down'
    return 'wrong'
  }
  catch {
    return 'down'
  }
}

async function isApiHealthy() {
  return (await probeApi()) === 'ok'
}

async function waitForApi() {
  const deadline = Date.now() + API_READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    const state = await probeApi()
    if (state === 'ok')
      return true
    if (state === 'wrong') {
      console.error('[dev:desktop] http://127.0.0.1:8787 is occupied by another app (not mb-browser-api).')
      console.error('[dev:desktop] Stop that process or free port 8787, then retry.')
      return false
    }
    await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  return false
}

function runAndWait(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0)
        resolve()
      else
        reject(new Error(`${command} ${args.join(' ')} exited with code ${code ?? 'unknown'}`))
    })
  })
}

// ADR-025：本地开发默认跑 Node 自建服务端（SQLite + 本地目录，数据在 apps/server/.data）；
// Cloudflare Worker 形态用 `pnpm dev:api` 单独起。
function startApi() {
  const child = spawn('pnpm', ['--filter', '@mb-browser/server', 'dev'], {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    detached: process.platform !== 'win32',
  })
  if (child.pid && process.platform !== 'win32')
    child.unref()
  return child
}

function stopApi() {
  if (!startedApi || !apiProcess?.pid)
    return
  try {
    if (process.platform === 'win32')
      apiProcess.kill('SIGTERM')
    else
      process.kill(-apiProcess.pid, 'SIGTERM')
  }
  catch {
    apiProcess.kill('SIGTERM')
  }
}

async function ensureWorkspaceLibsBuilt() {
  console.log('[dev:desktop] building @mb-browser/shared and @mb-browser/core…')
  await runAndWait('pnpm', ['--filter', '@mb-browser/shared', 'build'])
  await runAndWait('pnpm', ['--filter', '@mb-browser/core', 'build'])
}

function shutdown(signal) {
  if (shuttingDown) {
    console.log('[dev:desktop] force exit')
    stopApi()
    if (desktopProcess && !desktopProcess.killed)
      desktopProcess.kill('SIGKILL')
    process.exit(1)
    return
  }

  shuttingDown = true
  console.log('[dev:desktop] shutting down — stopping desktop first (syncing browsers if any)…')

  if (desktopProcess && !desktopProcess.killed) {
    desktopProcess.kill(signal)
    return
  }

  stopApi()
  process.exit(0)
}

async function main() {
  await ensureWorkspaceLibsBuilt()

  const configuredApi = readDesktopDevApiBaseUrl()
  const useRemoteApi = configuredApi && !isLocalApiBaseUrl(configuredApi)

  if (useRemoteApi) {
    console.log(`[dev:desktop] using remote API from .env.development: ${configuredApi}`)
    console.log('[dev:desktop] skipping local server (shell-only mode)')
  }
  else if (await isApiHealthy()) {
    console.log('[dev:desktop] API already running on http://127.0.0.1:8787')
  }
  else {
    const occupied = await probeApi()
    if (occupied === 'wrong') {
      console.error('[dev:desktop] http://127.0.0.1:8787 is occupied by another app (not mb-browser-api).')
      console.error('[dev:desktop] Free the port (e.g. stop `pnpm dev:api` or another local server) then retry.')
      process.exit(1)
    }
    console.log('[dev:desktop] starting local server (pnpm --filter @mb-browser/server dev)…')
    apiProcess = startApi()
    startedApi = true
    const ready = await waitForApi()
    if (!ready) {
      stopApi()
      console.error('[dev:desktop] API did not become ready in time')
      process.exit(1)
    }
    console.log('[dev:desktop] API ready on http://127.0.0.1:8787')
  }

  desktopProcess = spawn('pnpm', ['--filter', '@mb-browser/desktop', 'dev'], {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })

  process.on('SIGINT', () => shutdown('SIGINT'))
  if (process.platform !== 'win32')
    process.on('SIGTERM', () => shutdown('SIGTERM'))
  else
    process.on('SIGBREAK', () => shutdown('SIGBREAK'))

  desktopProcess.on('exit', (code) => {
    stopApi()
    process.exit(code ?? 0)
  })
}

main().catch((err) => {
  console.error('[dev:desktop] failed to start', err)
  stopApi()
  process.exit(1)
})
