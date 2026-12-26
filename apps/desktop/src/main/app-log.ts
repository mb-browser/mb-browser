import { app, dialog, shell } from 'electron'
import { access, appendFile, mkdir, readdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { format } from 'node:util'
import { formatLogLine, resolveMachineId, tryParseLogRecord } from '@mb-browser/core'
import { desktopSettingsStore, getSettings } from './settings-store.js'
import { tMain } from './locale.js'
import { writeStoreZip, buildStoreZip, type ZipStoreEntry } from './zip-store.js'
import { selectRecentCrashDumps, type CrashDumpLimits, type CrashDumpSelection } from './crash-dumps.js'

const LOG_RETENTION_DAYS = 14
const LOG_MAX_BYTES_PER_DAY = 10 * 1024 * 1024
const LOG_MAX_TOTAL_BYTES = 200 * 1024 * 1024
const EXPORT_MAX_LOG_FILES = 3
/** 自动上传诊断包上限；服务端限制 20 MB。 */
const DIAGNOSTICS_MAX_BYTES = 15 * 1024 * 1024

let installed = false
let writeQueue: Promise<void> = Promise.resolve()

function logsDir(): string {
  return join(app.getPath('userData'), 'logs')
}

function todayStamp(d = new Date()): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function logFilePath(day = todayStamp()): string {
  return join(logsDir(), `mb-browser-${day}.log`)
}

async function rotateIfNeeded(path: string, incomingBytes: number): Promise<void> {
  let size = 0
  try {
    size = (await stat(path)).size
  }
  catch {
    return
  }
  if (size + incomingBytes <= LOG_MAX_BYTES_PER_DAY)
    return

  const base = path.replace(/\.log$/, '')
  for (let index = 1; index < 100; index += 1) {
    const rotated = `${base}-${index}.log`
    try {
      await access(rotated)
    }
    catch {
      await rename(path, rotated)
      return
    }
  }
}

function appendLine(line: string): void {
  writeQueue = writeQueue.then(async () => {
    await mkdir(logsDir(), { recursive: true })
    const path = logFilePath()
    await rotateIfNeeded(path, Buffer.byteLength(`${line}\n`, 'utf8'))
    await appendFile(path, `${line}\n`, 'utf8')
  }).catch((err) => {
    // 避免日志写失败拖垮应用；仍打到原始 stderr
    originalError.call(console, '[AppLog] write failed', err)
  })
}

/** 退出/崩溃前等待写队列；超时后放弃，避免阻塞退出。 */
export async function flushAppLogs(timeoutMs = 500): Promise<void> {
  await Promise.race([
    writeQueue.catch(() => {}),
    new Promise<void>(resolve => setTimeout(resolve, timeoutMs)),
  ])
}

const originalLog = console.log.bind(console)
const originalWarn = console.warn.bind(console)
const originalError = console.error.bind(console)
const originalInfo = console.info.bind(console)

function tee(level: string, args: unknown[]): void {
  const raw = args.length === 1 && typeof args[0] === 'string' ? args[0] : null
  const record = raw ? tryParseLogRecord(raw) : null
  if (record) {
    appendLine(formatLogLine({
      ...record,
      ctx: {
        appVersion: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        ...record.ctx,
      },
    }))
    return
  }
  const stamp = new Date().toISOString()
  const body = format(...args)
  appendLine(`${stamp} [${level}] ${body}`)
}

async function pruneOldLogs(): Promise<void> {
  try {
    const dir = logsDir()
    const names = (await readdir(dir))
      .filter(name => name.startsWith('mb-browser-') && name.endsWith('.log'))
    const cutoff = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000
    const files: Array<{ path: string, size: number, mtimeMs: number }> = []

    for (const name of names) {
      try {
        const path = join(dir, name)
        const info = await stat(path)
        files.push({ path, size: info.size, mtimeMs: info.mtimeMs })
      }
      catch {
        // skip
      }
    }

    files.sort((a, b) => a.mtimeMs - b.mtimeMs)
    let totalBytes = files.reduce((sum, file) => sum + file.size, 0)
    const current = logFilePath()
    for (const file of files) {
      if (file.path === current)
        continue
      if (file.mtimeMs >= cutoff && totalBytes <= LOG_MAX_TOTAL_BYTES)
        continue
      try {
        await unlink(file.path)
        totalBytes -= file.size
      }
      catch {
        // skip
      }
    }
  }
  catch {
    // 目录可能尚不存在
  }
}

/** 启动时安装：console → 终端 + 按日落盘。 */
export function installAppFileLogging(): void {
  if (installed)
    return
  installed = true

  console.log = (...args: unknown[]) => {
    originalLog(...args)
    tee('INFO', args)
  }
  console.info = (...args: unknown[]) => {
    originalInfo(...args)
    tee('INFO', args)
  }
  console.warn = (...args: unknown[]) => {
    originalWarn(...args)
    tee('WARN', args)
  }
  console.error = (...args: unknown[]) => {
    originalError(...args)
    tee('ERROR', args)
  }

  void mkdir(logsDir(), { recursive: true }).then(() => pruneOldLogs())
  console.log(`[AppLog] file logging enabled dir=${logsDir()}`)
}

export function getAppLogsDir(): string {
  return logsDir()
}

/** Finder / Explorer 打开日志目录。 */
export async function openAppLogsFolder(): Promise<{ ok: true, path: string }> {
  const dir = logsDir()
  await mkdir(dir, { recursive: true })
  const err = await shell.openPath(dir)
  if (err)
    throw new Error(err)
  return { ok: true, path: dir }
}

async function listRecentLogFiles(limit = EXPORT_MAX_LOG_FILES): Promise<string[]> {
  const dir = logsDir()
  try {
    await access(dir)
  }
  catch {
    return []
  }
  const names = (await readdir(dir))
    .filter(n => n.startsWith('mb-browser-') && n.endsWith('.log'))
  const files: Array<{ path: string, mtimeMs: number }> = []
  for (const name of names) {
    try {
      const path = join(dir, name)
      files.push({ path, mtimeMs: (await stat(path)).mtimeMs })
    }
    catch {
      // skip
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return files.slice(0, limit).map(file => file.path)
}

function buildSupportMeta(crashDumps?: { included: string[], skipped: string[] }): Record<string, unknown> {
  const settings = getSettings()
  return {
    exportedAt: new Date().toISOString(),
    appName: app.getName(),
    appVersion: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    machineId: resolveMachineId(desktopSettingsStore),
    locale: settings.locale ?? null,
    apiBaseUrl: settings.apiBaseUrl || null,
    /** 支持包里的原生崩溃转储清单（只列文件名，不带本地路径） */
    ...(crashDumps ? { crashDumps } : {}),
    /** 不含 token / profile / cookies */
    note: tMain(crashDumps ? 'support.metaNoteWithDumps' : 'support.metaNote'),
  }
}

export type ExportSupportPackResult
  = | { ok: true, path: string }
    | { ok: false, canceled: true }

async function collectSupportEntries(options: {
  /** 整个包（日志 + 崩溃转储）的字节上限；不传表示不限 */
  maxTotalBytes?: number
  /**
   * 只有用户手动导出的支持包带原生崩溃转储。minidump 含进程内存片段，
   * 不进入（勾选同意后）自动上传的诊断包。
   */
  includeCrashDumps?: boolean
  crashDumpLimits?: CrashDumpLimits
  crashDumpDir?: string
} = {}): Promise<ZipStoreEntry[]> {
  // Electron crashReporter 的本地 minidump 目录（app.getPath('crashDumps')）
  let dumpSelection: CrashDumpSelection = { files: [], skipped: [] }
  if (options.includeCrashDumps) {
    try {
      const dumpDir = options.crashDumpDir ?? app.getPath('crashDumps')
      dumpSelection = await selectRecentCrashDumps(dumpDir, options.crashDumpLimits)
    }
    catch {
      // 取不到 dump 目录不影响其余诊断信息
    }
  }
  const dumpBytes = dumpSelection.files.reduce((sum, file) => sum + file.data.length, 0)
  const maxLogBytes = options.maxTotalBytes === undefined
    ? Number.POSITIVE_INFINITY
    : Math.max(0, options.maxTotalBytes - dumpBytes)

  const entries: ZipStoreEntry[] = [
    {
      name: 'meta.json',
      data: Buffer.from(`${JSON.stringify(buildSupportMeta(options.includeCrashDumps
        ? {
            included: dumpSelection.files.map(file => file.name),
            skipped: dumpSelection.skipped,
          }
        : undefined), null, 2)}\n`, 'utf8'),
    },
  ]
  for (const dump of dumpSelection.files) {
    entries.push({ name: `crash-dumps/${dump.name}`, data: dump.data })
  }

  let logBytes = 0
  let logCount = 0
  const logFiles = await listRecentLogFiles()
  for (const path of logFiles) {
    try {
      const data = await readFile(path)
      if (logBytes + data.length > maxLogBytes)
        break
      logBytes += data.length
      logCount += 1
      entries.push({ name: `logs/${basename(path)}`, data })
    }
    catch {
      // 跳过不可读文件
    }
  }

  if (logCount === 0) {
    entries.push({
      name: 'logs/README.txt',
      data: Buffer.from(`${tMain('support.noLogsReadme')}\n`, 'utf8'),
    })
  }

  return entries
}

/** 生成可直接上传的诊断 zip（meta + 最近日志，整个包不超过 DIAGNOSTICS_MAX_BYTES；不含崩溃转储）。 */
export async function buildDiagnosticsZip(): Promise<Buffer> {
  return buildStoreZip(await collectSupportEntries({ maxTotalBytes: DIAGNOSTICS_MAX_BYTES }))
}

/** 弹出另存为，打包最近日志 + 最近的崩溃转储 + meta.json。 */
export async function exportSupportPack(): Promise<ExportSupportPackResult> {
  await mkdir(logsDir(), { recursive: true })
  // 先刷一行，确保当天日志文件存在
  console.log('[AppLog] exporting support pack')

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const { canceled, filePath } = await dialog.showSaveDialog({
    title: tMain('support.exportTitle'),
    defaultPath: join(app.getPath('downloads'), `mb-browser-support-${stamp}.zip`),
    filters: [{ name: tMain('support.zipFilter'), extensions: ['zip'] }],
  })
  if (canceled || !filePath)
    return { ok: false, canceled: true }

  await writeStoreZip(filePath, await collectSupportEntries({ includeCrashDumps: true }))
  shell.showItemInFolder(filePath)
  return { ok: true, path: filePath }
}
