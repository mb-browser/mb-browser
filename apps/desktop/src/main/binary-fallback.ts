import { BrowserWindow } from 'electron'
import { execSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { tMain } from './locale.js'
import { showMessageBoxWithTimeout } from './async-dialog.js'

const MAX_DOWNLOAD_FAILURES = 3
const FAILURE_COUNT_FILE = 'binary-download-failures.json'

interface FailureRecord {
  count: number
  lastFailure: string
  /** 用户已选择使用本地浏览器 —— 跳过后续提示。 */
  userAcceptedLocal: boolean
}

// ---------------------------------------------------------------------------
// 本地浏览器探测
// ---------------------------------------------------------------------------

const LINUX_BROWSER_PATHS = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
]

const MACOS_BROWSER_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
]

const WINDOWS_BROWSER_NAMES = ['chrome.exe', 'msedge.exe', 'brave.exe']

function detectLocalBrowser(): string | null {
  // 尊重显式覆盖
  if (process.env.CLOAKBROWSER_BINARY_PATH)
    return null // 已由 cloakbrowser 自身处理

  const platform = process.platform

  if (platform === 'linux') {
    for (const p of LINUX_BROWSER_PATHS) {
      if (existsSync(p))
        return p
    }
    // 回退到 `which` 查找
    for (const name of ['google-chrome', 'chromium-browser', 'chromium']) {
      try {
        const result = execSync(`which ${name}`, { encoding: 'utf8' }).trim()
        if (result)
          return result
      }
      catch { /* 未找到 */ }
    }
  }
  else if (platform === 'darwin') {
    for (const p of MACOS_BROWSER_PATHS) {
      if (existsSync(p))
        return p
    }
  }
  else if (platform === 'win32') {
    const programFiles = process.env['ProgramFiles'] || 'C:\\Program Files'
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    for (const base of [programFiles, programFilesX86]) {
      for (const name of WINDOWS_BROWSER_NAMES) {
        const full = join(base, 'Google', 'Chrome', 'Application', name)
        if (existsSync(full))
          return full
      }
    }
    // Windows 上的 Edge 通常在固定路径
    const edgePath = join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    if (existsSync(edgePath))
      return edgePath
  }

  return null
}

// ---------------------------------------------------------------------------
// 失败计数（跨应用重启持久化）
// ---------------------------------------------------------------------------

function getFailureFilePath(): string {
  return join(app.getPath('userData'), FAILURE_COUNT_FILE)
}

function readFailureRecord(): FailureRecord {
  try {
    const filePath = getFailureFilePath()
    if (existsSync(filePath)) {
      const raw = readFileSync(filePath, 'utf8')
      return JSON.parse(raw) as FailureRecord
    }
  }
  catch { /* 忽略解析错误 */ }
  return { count: 0, lastFailure: '', userAcceptedLocal: false }
}

function writeFailureRecord(record: FailureRecord): void {
  try {
    const dir = app.getPath('userData')
    if (!existsSync(dir))
      mkdirSync(dir, { recursive: true })
    writeFileSync(getFailureFilePath(), JSON.stringify(record, null, 2))
  }
  catch (err) {
    console.error('[BinaryFallback] failed to write failure record:', err)
  }
}

// ---------------------------------------------------------------------------
// 公共 API
// ---------------------------------------------------------------------------

/**
 * 记录一次 cloakbrowser 下载失败。
 * 返回更新后的失败次数。
 */
export function trackDownloadFailure(error: unknown): number {
  const record = readFailureRecord()
  record.count += 1
  record.lastFailure = new Date().toISOString()
  writeFailureRecord(record)
  const msg = error instanceof Error ? error.message : String(error)
  console.log(`[BinaryFallback] download failure #${record.count}: ${msg}`)
  return record.count
}

/** 重置失败计数（例如下载成功后）。 */
export function resetDownloadFailures(): void {
  writeFailureRecord({ count: 0, lastFailure: '', userAcceptedLocal: false })
}

/**
 * 判断是否应提示用户改用本地浏览器。
 * 失败次数 >= MAX 且用户尚未接受时返回 true。
 */
export function shouldPromptLocalFallback(): boolean {
  const record = readFailureRecord()
  return record.count >= MAX_DOWNLOAD_FAILURES && !record.userAcceptedLocal
}

/**
 * 弹窗询问用户是否使用本地系统浏览器。
 * 接受时返回探测到的浏览器路径，否则返回 null。
 */
export async function promptLocalBrowserFallback(): Promise<string | null> {
  const localBrowser = detectLocalBrowser()
  if (!localBrowser) {
    console.log('[BinaryFallback] no local browser detected — cannot offer fallback')
    return null
  }

  const parent = BrowserWindow.getFocusedWindow() ?? undefined

  const buttons = [tMain('binaryFallback.useLocal'), tMain('binaryFallback.cancel')]
  const detail = parent
    ? [
        tMain('binaryFallback.detailIntro', { attempts: String(MAX_DOWNLOAD_FAILURES) }),
        '',
        tMain('binaryFallback.detailBrowserAt'),
        `  ${localBrowser}`,
        '',
        tMain('binaryFallback.detailAsk'),
        tMain('binaryFallback.detailEnvHint'),
      ].join('\n')
    : [
        tMain('binaryFallback.detailBrowserAt'),
        `  ${localBrowser}`,
        '',
        tMain('binaryFallback.detailAskShort'),
      ].join('\n')
  // 异步 + 超时按「取消」处理，不阻塞主进程事件循环
  const { response: choice } = await showMessageBoxWithTimeout(parent, {
    type: 'warning',
    buttons,
    defaultId: 0,
    cancelId: 1,
    title: tMain('binaryFallback.title'),
    message: tMain('binaryFallback.message'),
    detail,
  })

  if (choice === 0) {
    // 标记用户已接受 —— 避免再次提示
    const record = readFailureRecord()
    record.userAcceptedLocal = true
    writeFailureRecord(record)

    console.log(`[BinaryFallback] user accepted local browser: ${localBrowser}`)
    return localBrowser
  }

  return null
}

/**
 * 通过设置环境变量把本地浏览器路径作为回退。
 * cloakbrowser 的 ensureBinary() 会优先检查该变量。
 */
export function applyLocalBrowserOverride(binaryPath: string): void {
  process.env.CLOAKBROWSER_BINARY_PATH = binaryPath
  console.log(`[BinaryFallback] set CLOAKBROWSER_BINARY_PATH=${binaryPath}`)
}
