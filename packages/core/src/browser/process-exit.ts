import { execFile } from 'node:child_process'
import { platform } from 'node:os'
import { promisify } from 'node:util'
import { listBrowserDirPids } from './process-query.js'

const execFileAsync = promisify(execFile)
const IS_WIN32 = platform() === 'win32'

/** 等待 Chromium 子进程退出（尽力而为）。 */
export async function waitForProcessExit(
  pid: number | null,
  timeoutMs = 15_000,
): Promise<void> {
  if (!pid)
    return

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    catch {
      return
    }
  }
}

/**
 * 只按精确 `--user-data-dir=<browserDir>` 匹配；
 * 以前还按 browserDir 子串匹配，会把命令行含该路径的 mihomo / 查询进程自身当成浏览器。
 */
export async function listBrowserProcessPids(browserDir: string): Promise<number[]> {
  return listBrowserDirPids(browserDir)
}

export async function isBrowserProcessRunning(browserDir: string): Promise<boolean> {
  const pids = await listBrowserProcessPids(browserDir)
  return pids.length > 0
}

/** 等待不再有 Chromium 进程使用该 user-data 目录（macOS/Linux/Windows）。 */
export async function waitForBrowserDirProcessExit(
  browserDir: string,
  timeoutMs = 15_000,
): Promise<void> {
  const initial = await listBrowserProcessPids(browserDir)
  if (initial.length === 0)
    return

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const alive = initial.filter((pid) => {
      try {
        process.kill(pid, 0)
        return true
      }
      catch {
        return false
      }
    })
    if (alive.length === 0) {
      // 可能还有新拉起的子进程；最终确认一次
      if (!(await isBrowserProcessRunning(browserDir)))
        return
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
}

/** 单条 taskkill 的等待上限：GUI 进程偶尔不响应，不能让 stop 线性膨胀。 */
const TASKKILL_GRACEFUL_TIMEOUT_MS = 3_000
const TASKKILL_FORCE_TIMEOUT_MS = 10_000

async function killProcessesGraceful(pids: number[], gracefulMs: number): Promise<void> {
  if (IS_WIN32) {
    // 不带 /F 的 taskkill /PID 会发送 CTRL_BREAK_EVENT（Windows 上的优雅退出）。
    // 并发发送 + 单条有界：扩展/多子进程场景下串行等待会线性放大 stop 时长
    // （20+ 进程时单次 stop 可到数分钟）。
    await Promise.allSettled(pids.map(childPid =>
      execFileAsync('taskkill', ['/PID', String(childPid), '/T'], {
        timeout: TASKKILL_GRACEFUL_TIMEOUT_MS,
      }).catch(() => {}),
    ))
    await Promise.all(pids.map(childPid => waitForProcessExit(childPid, gracefulMs)))
  }
  else {
    for (const childPid of pids) {
      try {
        process.kill(childPid, 'SIGTERM')
      }
      catch {
        // 进程已不存在
      }
    }
    await Promise.all(pids.map(childPid => waitForProcessExit(childPid, gracefulMs)))
  }
}

async function killProcessesForce(pids: number[]): Promise<void> {
  if (IS_WIN32) {
    await Promise.allSettled(pids.map(childPid =>
      execFileAsync('taskkill', ['/F', '/PID', String(childPid), '/T'], {
        timeout: TASKKILL_FORCE_TIMEOUT_MS,
      }).catch(() => {}),
    ))
  }
  else {
    for (const childPid of pids) {
      try {
        process.kill(childPid, 'SIGKILL')
      }
      catch {
        // 进程已不存在
      }
    }
  }
}

/**
 * macOS 上点击窗口关闭按钮后 Chromium 常常仍存活；需在打包 tar 或同步前杀掉，
 * 否则会卡在锁定的 Browser 文件上。Windows 由 taskkill 处理。
 */
export async function terminateBrowserProcess(
  browserDir: string,
  pid: number | null,
  options?: { gracefulMs?: number },
): Promise<void> {
  const gracefulMs = options?.gracefulMs ?? 2000
  const pids = new Set(await listBrowserProcessPids(browserDir))
  if (pid)
    pids.add(pid)

  if (pids.size === 0)
    return

  const pidsArr = [...pids]
  await killProcessesGraceful(pidsArr, gracefulMs)

  const remainingArr = [...pidsArr, ...(await listBrowserProcessPids(browserDir))]
  await killProcessesForce(remainingArr)

  await waitForBrowserDirProcessExit(browserDir, 3000)
}
