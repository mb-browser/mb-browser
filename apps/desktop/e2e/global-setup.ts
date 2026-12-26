import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { loginClient, waitForApi } from './helpers/api.js'
import type { E2eRuntimeState } from './helpers/runtime-state.js'

const execFileAsync = promisify(execFile)
const __dirname = dirname(fileURLToPath(import.meta.url))
const desktopRoot = join(__dirname, '..')
const repoRoot = join(desktopRoot, '../..')
const API_BASE_URL = process.env.E2E_API_URL ?? 'http://127.0.0.1:8787'
const E2E_USERNAME = process.env.E2E_USERNAME ?? 'admin'
const E2E_PASSWORD = process.env.E2E_PASSWORD ?? 'IgNDM84KjGxrcWyT'

async function run(command: string, args: string[], cwd = repoRoot): Promise<void> {
  await execFileAsync(command, args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
    // Windows 上 pnpm 是 .cmd，需要 shell 才能解析
    shell: process.platform === 'win32',
  })
}

async function isApiHealthy(): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE_URL}/health`)
    return res.ok
  }
  catch {
    return false
  }
}

/** 端口是否已有进程监听：用于区分「API 正在启动」与「被其他程序占用」。 */
function isPortOpen(hostname: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: hostname, port })
    socket.setTimeout(1_000)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('timeout', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', () => resolve(false))
  })
}

function apiEndpoint(): { hostname: string, port: number } {
  const url = new URL(API_BASE_URL)
  const port = url.port
    ? Number(url.port)
    : url.protocol === 'https:'
      ? 443
      : 80
  return { hostname: url.hostname, port }
}

function startApi(): { pid: number } {
  const isWin = process.platform === 'win32'
  const child = spawn('pnpm', ['--filter', '@mb-browser/api', 'dev'], {
    cwd: repoRoot,
    stdio: 'inherit',
    // Windows 不支持 detached 进程组
    detached: !isWin,
    shell: isWin,
  })
  if (!child.pid)
    throw new Error('Failed to start API process')
  // Windows 上保存 PID 供 taskkill；POSIX 上 unref，使其不随父进程退出
  if (!isWin)
    child.unref()
  return { pid: child.pid }
}

export default async function globalSetup(): Promise<void> {
  let startedApi = false
  let apiPid: number | undefined

  // 新迁移必须显式应用：wrangler dev 不会自动建表，缺表/缺列会让用例 500
  await run('pnpm', ['migrate:local'])

  if (!(await isApiHealthy())) {
    const { hostname, port } = apiEndpoint()
    if (await isPortOpen(hostname, port)) {
      // 端口已有进程：可能只是上一次启动中的 API；给 10s 确认，仍无 /health 就明确报错
      // 而不是空等 90s 后报 "API not ready"（无法判断是慢启动还是端口被别的程序占用）。
      try {
        await waitForApi(API_BASE_URL, 10_000)
      }
      catch {
        throw new Error(
          `[e2e] ${hostname}:${port} is already in use but ${API_BASE_URL}/health is unavailable.\n`
          + `Stop the conflicting process (Windows: netstat -ano | findstr :${port}) `
          + 'or set E2E_API_URL to the API the desktop build points at.',
        )
      }
    }
    else {
      console.log('[e2e] starting local API…')
      ;({ pid: apiPid } = startApi())
      startedApi = true
    }
  }

  await waitForApi(API_BASE_URL)

  if (process.env.E2E_SKIP_BUILD !== '1') {
    console.log('[e2e] building shared, core, desktop…')
    await run('pnpm', ['--filter', '@mb-browser/shared', 'build'])
    await run('pnpm', ['--filter', '@mb-browser/core', 'build'])
    await run('pnpm', ['--filter', '@mb-browser/desktop', 'build'])
  }

  const fixtureDir = join(tmpdir(), `mb-browser-desktop-e2e-${Date.now()}`)
  const settingsPath = join(fixtureDir, 'settings.json')
  const browsersDir = join(fixtureDir, 'browsers')
  await mkdir(browsersDir, { recursive: true })

  const login = await loginClient(API_BASE_URL, E2E_USERNAME, E2E_PASSWORD)
  await writeFile(settingsPath, `${JSON.stringify({
    apiBaseUrl: API_BASE_URL,
    machineId: `e2e-desktop-${Date.now()}`,
    accessToken: login.accessToken,
    refreshToken: login.refreshToken,
    accessTokenExpiresAt: login.expiresAt,
    username: login.username,
  }, null, 2)}\n`, 'utf8')

  const state: E2eRuntimeState = {
    fixtureDir,
    settingsPath,
    browsersDir,
    apiBaseUrl: API_BASE_URL,
    accessToken: login.accessToken,
    startedApi,
    apiPid,
  }

  await writeFile(join(__dirname, '.runtime.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  console.log(`[e2e] fixture ready at ${fixtureDir}`)
}
