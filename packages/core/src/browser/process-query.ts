import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { platform } from 'node:os'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const IS_WIN32 = platform() === 'win32'
const IS_LINUX = platform() === 'linux'

/**
 * 按命令行片段查进程 PID。
 *
 * Windows 用 PowerShell CIM（wmic 已在新版 Windows 移除）；Linux 扫 `/proc`；macOS 用 `pgrep -f`。
 * 两种实现都排除当前进程。
 * 注意：子串匹配会命中命令行里带该路径的任何进程；查浏览器进程请用 `listBrowserDirPids`。
 */
export async function listProcessPidsByCommandLine(needle: string): Promise<number[]> {
  if (IS_WIN32) {
    const escaped = needle.replace(/'/g, "''")
    return runWindowsQuery(
      `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${escaped}*' } | Select-Object -ExpandProperty ProcessId`,
    )
  }
  if (IS_LINUX)
    return (await scanProcCmdlines(cmdline => cmdline.includes(Buffer.from(needle)))).map(p => p.pid)
  return runPgrep(needle)
}

/** Windows 上只把这些可执行文件当浏览器进程（CloakBrowser / 本地回退）。 */
export const BROWSER_EXECUTABLE_NAMES_WIN32 = ['chrome.exe', 'chromium.exe', 'msedge.exe'] as const

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 只匹配精确的 `--user-data-dir=<browserDir>` 参数（后接空白 / 引号 / 行尾）。
 * 避免命中命令行含 `<browserDir>/.proxy-core/...` 的 mihomo，或前缀相同的兄弟目录。
 * 结果是 POSIX ERE 与 JS / .NET 正则都能理解的子集。
 */
export function posixUserDataDirPattern(browserDir: string): string {
  return `--user-data-dir=${escapeRegex(browserDir)}( |"|$)`
}

/**
 * Windows 查询脚本——按浏览器可执行文件名过滤，并排除 PowerShell 自身（`$PID`）；
 * 否则查询进程自己的命令行包含 browserDir，`isBrowserProcessRunning` 恒为 true。
 * 待 Windows 实机验证。
 */
export function windowsProcessQueryScript(browserDir: string, options: { mainProcessOnly?: boolean }): string {
  const pattern = `--user-data-dir=${escapeRegex(browserDir)}(\\s|"|$)`.replace(/'/g, "''")
  const names = BROWSER_EXECUTABLE_NAMES_WIN32.map(name => `'${name}'`).join(',')
  const conditions = [
    '$_.ProcessId -ne $PID',
    `@(${names}) -contains $_.Name.ToLower()`,
    `$_.CommandLine -match '${pattern}'`,
  ]
  if (options.mainProcessOnly)
    conditions.push(`$_.CommandLine -notlike '*--type=*'`)
  return `Get-CimInstance Win32_Process | Where-Object { ${conditions.join(' -and ')} } | Select-Object -ExpandProperty ProcessId`
}

/** 使用该 user-data 目录的浏览器进程 PID（含子进程）。 */
export async function listBrowserDirPids(browserDir: string): Promise<number[]> {
  if (IS_WIN32)
    return runWindowsQuery(windowsProcessQueryScript(browserDir, {}))
  if (IS_LINUX)
    return (await scanProcCmdlines(cmdline => hasUserDataDirArg(cmdline, browserDir))).map(p => p.pid)
  return runPgrep(posixUserDataDirPattern(browserDir))
}

const NUL = 0
const SPACE = 0x20
const QUOTE = 0x22

/**
 * 按字节判断命令行里是否有精确的 `--user-data-dir=<browserDir>` 参数。
 * 与 posixUserDataDirPattern 同一语义（后接分隔符或结尾），但不经过正则与 locale：
 * C / POSIX locale 下 `pgrep -f` 匹配不到含非 ASCII 字符的路径。
 * 分隔符同时认 NUL 与空格——Chromium 子进程会把 argv 改写成空格连接的一整段。
 */
export function hasUserDataDirArg(cmdline: Uint8Array, browserDir: string): boolean {
  const haystack = Buffer.from(cmdline.buffer, cmdline.byteOffset, cmdline.byteLength)
  const needle = Buffer.from(`--user-data-dir=${browserDir}`)
  let from = 0
  while (true) {
    const at = haystack.indexOf(needle, from)
    if (at < 0)
      return false
    const next = haystack[at + needle.length]
    if (next === undefined || next === NUL || next === SPACE || next === QUOTE)
      return true
    from = at + 1
  }
}

/** Linux：读 `/proc/<pid>/cmdline`（NUL 分隔的原始字节），排除当前进程；读不到的（已退出 / 无权限）跳过。 */
async function scanProcCmdlines(match: (cmdline: Buffer) => boolean): Promise<Array<{ pid: number, cmdline: Buffer }>> {
  let entries: string[]
  try {
    entries = await readdir('/proc')
  }
  catch {
    return []
  }
  const found: Array<{ pid: number, cmdline: Buffer }> = []
  await Promise.all(entries.map(async (name) => {
    if (!/^\d+$/.test(name))
      return
    const pid = Number.parseInt(name, 10)
    if (pid === process.pid)
      return
    try {
      const cmdline = await readFile(`/proc/${name}/cmdline`)
      if (cmdline.byteLength > 0 && match(cmdline))
        found.push({ pid, cmdline })
    }
    catch {
      // 进程已退出或不可读
    }
  }))
  return found.sort((a, b) => a.pid - b.pid)
}

async function runWindowsQuery(script: string): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync('powershell', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      script,
    ])
    return parsePids(stdout)
  }
  catch {
    return []
  }
}

async function runPgrep(pattern: string): Promise<number[]> {
  try {
    // `--`：模式以 `-` 开头时不被当成选项
    const { stdout } = await execFileAsync('pgrep', ['-f', '--', pattern])
    return parsePids(stdout)
  }
  catch {
    return []
  }
}

function parsePids(stdout: string): number[] {
  const pids: number[] = []
  for (const line of stdout.trim().split(/\r?\n/)) {
    const pid = Number.parseInt(line.trim(), 10)
    if (Number.isFinite(pid) && pid !== process.pid)
      pids.push(pid)
  }
  return pids
}

/**
 * 主浏览器进程 PID（排除 `--type=` 子进程）。
 * macOS 的 Dock、Windows 的任务栏图标挂在主进程上。
 */
export async function resolveMainProcessPidForBrowserDir(browserDir: string): Promise<number | null> {
  if (IS_WIN32) {
    const pids = await runWindowsQuery(windowsProcessQueryScript(browserDir, { mainProcessOnly: true }))
    return pids[0] ?? null
  }

  if (IS_LINUX) {
    const procs = await scanProcCmdlines(cmdline => hasUserDataDirArg(cmdline, browserDir))
    const main = procs.find(p => !p.cmdline.includes(Buffer.from('--type=')))
    return (main ?? procs[0])?.pid ?? null
  }

  const pids = await runPgrep(posixUserDataDirPattern(browserDir))
  if (pids.length === 0)
    return null

  for (const pid of pids) {
    try {
      const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'command='])
      if (!stdout.includes('--type='))
        return pid
    }
    catch {
      // 进程已退出，继续下一个
    }
  }
  return pids[0] ?? null
}
