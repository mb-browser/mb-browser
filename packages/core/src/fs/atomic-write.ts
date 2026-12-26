import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from 'node:fs'
import { open, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

export interface AtomicWriteOptions {
  /** 新文件权限（POSIX）；Windows 忽略。 */
  mode?: number
}

const IS_WIN = process.platform === 'win32'

/**
 * Windows 上目标文件被杀软 / 索引器 / 另一个读者短暂打开时，rename 报 EPERM / EBUSY / EACCES，
 * 稍后重试即可成功。其他平台上这些是真实的权限错误，不重试。
 */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RENAME_RETRY_ATTEMPTS = 6
const RENAME_RETRY_DELAY_MS = 40

export interface RenameRetryOptions<R> {
  platform?: NodeJS.Platform
  rename?: (from: string, to: string) => R
  /** 总尝试次数（含第一次）。 */
  attempts?: number
  /** 首次重试前的等待；之后线性递增。 */
  delayMs?: number
}

function shouldRetryRename(error: unknown, platform: NodeJS.Platform): boolean {
  return platform === 'win32' && RENAME_RETRY_CODES.has((error as NodeJS.ErrnoException)?.code ?? '')
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export function renameWithRetrySync(from: string, to: string, options: RenameRetryOptions<void> = {}): void {
  const platform = options.platform ?? process.platform
  const impl = options.rename ?? renameSync
  const attempts = Math.max(1, options.attempts ?? RENAME_RETRY_ATTEMPTS)
  const delayMs = options.delayMs ?? RENAME_RETRY_DELAY_MS
  for (let attempt = 1; ; attempt += 1) {
    try {
      impl(from, to)
      return
    }
    catch (error) {
      if (attempt >= attempts || !shouldRetryRename(error, platform))
        throw error
      sleepSync(delayMs * attempt)
    }
  }
}

export async function renameWithRetry(from: string, to: string, options: RenameRetryOptions<Promise<void>> = {}): Promise<void> {
  const platform = options.platform ?? process.platform
  const impl = options.rename ?? rename
  const attempts = Math.max(1, options.attempts ?? RENAME_RETRY_ATTEMPTS)
  const delayMs = options.delayMs ?? RENAME_RETRY_DELAY_MS
  for (let attempt = 1; ; attempt += 1) {
    try {
      await impl(from, to)
      return
    }
    catch (error) {
      if (attempt >= attempts || !shouldRetryRename(error, platform))
        throw error
      await new Promise(resolve => setTimeout(resolve, delayMs * attempt))
    }
  }
}

/** 同目录临时文件：`<name>.tmp-<uuid>`（同步排除规则按此前缀忽略 `.mb-sync-state.json.tmp-*`）。 */
function tempPathFor(target: string): string {
  return join(dirname(target), `${basename(target)}.tmp-${randomUUID()}`)
}

/**
 * 原子写——写同目录临时文件 → fsync → rename。
 * 崩溃时目标文件要么是旧内容要么是新内容，不会截断；并发写各用各的临时文件，最后一个 rename 胜出。
 */
export async function writeFileAtomic(target: string, data: string | Uint8Array, options: AtomicWriteOptions = {}): Promise<void> {
  const tmp = tempPathFor(target)
  try {
    const fh = await open(tmp, 'wx', options.mode ?? 0o666)
    try {
      await fh.writeFile(data)
      await fh.sync()
    }
    finally {
      await fh.close()
    }
    await renameWithRetry(tmp, target)
  }
  catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
  await fsyncDir(dirname(target))
}

/** 同步版本：供 Desktop 主进程的同步 SettingsStore 使用。 */
export function writeFileAtomicSync(target: string, data: string | Uint8Array, options: AtomicWriteOptions = {}): void {
  const tmp = tempPathFor(target)
  try {
    const fd = openSync(tmp, 'wx', options.mode ?? 0o666)
    try {
      const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
      let off = 0
      while (off < buf.byteLength)
        off += writeSync(fd, buf, off, buf.byteLength - off)
      fsyncSync(fd)
    }
    finally {
      closeSync(fd)
    }
    renameWithRetrySync(tmp, target)
  }
  catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
  if (!IS_WIN) {
    try {
      const dfd = openSync(dirname(target), 'r')
      try {
        fsyncSync(dfd)
      }
      finally {
        closeSync(dfd)
      }
    }
    catch {
      // 目录 fsync 不是所有文件系统都支持；尽力而为
    }
  }
}

/**
 * 把已写完的文件刷到存储设备。调用方随后要删除它的另一份副本（导出包回写后删明文）时才需要。
 * 用读写方式打开：Windows 的 FlushFileBuffers 要求句柄有写权限。
 */
export async function fsyncFile(path: string): Promise<void> {
  const fh = await open(path, 'r+')
  try {
    await fh.sync()
  }
  finally {
    await fh.close()
  }
}

/** 让目录项（新建 / rename / 删除）落盘；Windows 不支持，其余平台尽力而为。 */
export async function fsyncDir(dir: string): Promise<void> {
  if (IS_WIN)
    return
  try {
    const dh = await open(dir, 'r')
    try {
      await dh.sync()
    }
    finally {
      await dh.close()
    }
  }
  catch {
    // 同上：尽力而为
  }
}
