import { chmod, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 导出过程中的明文只靠 try/finally 清理；进程崩溃、被杀或强制退出时会留在临时目录
 * （完整 profile、storage-state、含代理密钥的 launch 配置）。这里提供启动清扫与退出时的中止登记。
 */
export const EXPORT_TEMP_PREFIXES = ['mb-export-stage-', 'mb-export-ext-', 'mb-export-proxy-'] as const

export function isExportTempDirName(name: string): boolean {
  return EXPORT_TEMP_PREFIXES.some(prefix => name.startsWith(prefix))
}

export type ExportTempPrefix = typeof EXPORT_TEMP_PREFIXES[number]

/**
 * 导出临时目录里的属主文件（`{ pid }`），导出期间定时刷新 mtime 作为心跳。
 * 目录 mtime 只在直接子项增删时变化，超过 1 小时的导出会被另一个导出的清扫当成遗留；
 * 所以「是否还有人在用」看属主，不看目录年龄。
 */
export const EXPORT_OWNER_FILE = '.mb-export-owner'

const OWNER_HEARTBEAT_MS = 20_000
/** 心跳停了这么久就不再认属主：pid 存活可能只是被别的进程复用了。 */
const OWNER_STALE_MS = 10 * 60_000

export interface ExportTempDir {
  path: string
  /** 停止心跳；之后由调用方删除目录。 */
  release: () => Promise<void>
}

/** 建一个带属主登记的导出临时目录（0700）。 */
export async function createExportTempDir(
  parent: string,
  prefix: ExportTempPrefix,
  options: { heartbeatMs?: number } = {},
): Promise<ExportTempDir> {
  const path = await mkdtemp(join(parent, prefix))
  await chmod(path, 0o700).catch(() => {})
  const owner = join(path, EXPORT_OWNER_FILE)
  await writeFile(owner, `${JSON.stringify({ pid: process.pid })}\n`, { encoding: 'utf8', mode: 0o600 })
  let stopped = false
  let inFlight: Promise<void> = Promise.resolve()
  const timer = setInterval(() => {
    if (stopped)
      return
    const now = new Date()
    // 记下在途的心跳写：release() 必须等它落地，否则刚 release 就被刷新的 mtime 会让目录
    // 在清扫方眼里「还活着」，白等一个 OWNER_STALE_MS
    inFlight = utimes(owner, now, now).catch(() => {})
  }, options.heartbeatMs ?? OWNER_HEARTBEAT_MS)
  // 心跳不该拖住进程退出
  timer.unref()
  return {
    path,
    release: async () => {
      stopped = true
      clearInterval(timer)
      await inFlight
    },
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
  catch (error) {
    // EPERM：进程存在但属于别的用户
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

type OwnerState = 'alive' | 'dead' | 'unknown'

async function exportTempDirOwner(dir: string, now: number): Promise<OwnerState> {
  const owner = join(dir, EXPORT_OWNER_FILE)
  let pid: unknown
  try {
    pid = (JSON.parse(await readFile(owner, 'utf8')) as { pid?: unknown } | null)?.pid
  }
  catch {
    return 'unknown'
  }
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0)
    return 'unknown'
  if (!isPidAlive(pid))
    return 'dead'
  const info = await stat(owner).catch(() => null)
  return info && now - info.mtimeMs < OWNER_STALE_MS ? 'alive' : 'dead'
}

/**
 * 删除临时目录下遗留的导出目录，返回被删除的目录名。
 * - 有属主文件：属主还活着就不动（不论年龄），属主已死就删（不论年龄）；
 * - 没有或读不懂属主文件：按 `minAgeMs` 判断目录最后修改时间。
 */
export async function sweepStaleExportTempDirs(options: {
  tempRoot?: string
  minAgeMs?: number
  now?: number
} = {}): Promise<string[]> {
  const tempRoot = options.tempRoot ?? tmpdir()
  const minAgeMs = options.minAgeMs ?? 0
  const now = options.now ?? Date.now()
  const entries = await readdir(tempRoot, { withFileTypes: true }).catch(() => [])
  const removed: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !isExportTempDirName(entry.name))
      continue
    const path = join(tempRoot, entry.name)
    const owner = await exportTempDirOwner(path, now)
    if (owner === 'alive')
      continue
    if (owner === 'unknown' && minAgeMs > 0) {
      const info = await stat(path).catch(() => null)
      if (!info || now - info.mtimeMs < minAgeMs)
        continue
    }
    try {
      await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      removed.push(entry.name)
    }
    catch {
      // 被占用（Windows）等：留给下一次清扫
    }
  }
  return removed
}

export interface ExportRegistry {
  /** 运行一次导出并登记；`signal` 传给 `exportBrowserPackage`。 */
  run: <T>(task: (signal: AbortSignal) => Promise<T>) => Promise<T>
  /** 中止全部进行中的导出，并等待它们的清理（finally）完成，最多等 `timeoutMs`。 */
  abortAll: (timeoutMs: number) => Promise<{ aborted: number, timedOut: boolean }>
  size: () => number
}

export function createExportRegistry(): ExportRegistry {
  const active = new Set<{ controller: AbortController, settled: Promise<void> }>()
  return {
    async run(task) {
      const controller = new AbortController()
      const promise = task(controller.signal)
      const entry = { controller, settled: promise.then(() => {}, () => {}) }
      active.add(entry)
      try {
        return await promise
      }
      finally {
        active.delete(entry)
      }
    },
    async abortAll(timeoutMs) {
      const entries = [...active]
      if (entries.length === 0)
        return { aborted: 0, timedOut: false }
      for (const entry of entries)
        entry.controller.abort()
      let timer: ReturnType<typeof setTimeout> | undefined
      const timedOut = await Promise.race([
        Promise.all(entries.map(entry => entry.settled)).then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), timeoutMs)
        }),
      ])
      clearTimeout(timer)
      return { aborted: entries.length, timedOut }
    },
    size: () => active.size,
  }
}
