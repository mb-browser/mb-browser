import { mkdir, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { parseZip } from '@mb-browser/shared'
import type { BrowserExtensionSummary, ExtensionDownloadCredentialsResponse } from '@mb-browser/shared'
import type { ApiClient } from '../api/client.js'

/**
 * ADR-020 §5：启动前把 Browser 登记的扩展物化到机器级共享缓存。
 * 目录约定 `<cacheRoot>/<sha256>/`（内容寻址，跨 Browser 复用）；
 * 哨兵文件 .mb-ext-ok 标记完成；下载字节按 sha256 复核；tmp 目录 + rename 原子发布。
 */

export const EXTENSIONS_SENTINEL = '.mb-ext-ok'
const MAX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

async function isMaterialized(dir: string): Promise<boolean> {
  try {
    const sentinel = await stat(join(dir, EXTENSIONS_SENTINEL))
    const manifest = await stat(join(dir, 'manifest.json'))
    return sentinel.isFile() && manifest.isFile()
  }
  catch {
    return false
  }
}

async function fetchPackageBytes(
  api: ApiClient,
  browserId: string,
  creds: ExtensionDownloadCredentialsResponse,
  ext: BrowserExtensionSummary,
): Promise<Uint8Array> {
  const presigned = creds.objects[ext.sha256]
  if (creds.mode === 'presigned' && presigned?.url) {
    const res = await fetch(presigned.url)
    if (!res.ok)
      throw new Error(`extension download failed: ${res.status} ${res.statusText}`)
    return new Uint8Array(await res.arrayBuffer())
  }
  const data = await api.downloadExtensionContent(browserId, ext.sha256)
  if (!data)
    throw new Error(`extension package missing on server: ${ext.sha256}`)
  return new Uint8Array(data)
}

async function unpackToDir(bytes: Uint8Array, dir: string, sha256: string): Promise<void> {
  const entries = await parseZip(bytes, { maxTotalBytes: MAX_UNCOMPRESSED_BYTES })

  // 先解到临时目录再原子 rename，避免并发实例读到半写目录
  const tmpDir = `${dir}.tmp-${randomBytes(6).toString('hex')}`
  try {
    await mkdir(tmpDir, { recursive: true })
    for (const entry of entries) {
      const target = join(tmpDir, entry.name)
      // parseZip 已拒绝绝对路径与 ..，但再挡一次 symlink-escape 目标（join 归一化后仍在 tmpDir 内）
      if (!target.startsWith(tmpDir))
        throw new Error(`zip entry escapes cache dir: ${entry.name}`)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, entry.data as Uint8Array | Buffer)
    }
    await writeFile(join(tmpDir, EXTENSIONS_SENTINEL), sha256, 'utf8')
    // 目标已被其他进程完整物化 → 复用，绝不 rm（运行中的浏览器可能正读取它）
    if (await isMaterialized(dir)) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      return
    }
    // 只清理不完整的残留目录
    await rm(dir, { recursive: true, force: true })
    try {
      await rename(tmpDir, dir)
    }
    catch (err) {
      // 并发发布：别人先 rename 成功了
      if (await isMaterialized(dir)) {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
        return
      }
      throw err
    }
  }
  catch (err) {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    throw err
  }
}

/** 按 `<cacheRoot>/<sha>` 做进程内互斥，同一扩展只下载 / 解包一次。 */
const inflight = new Map<string, Promise<void>>()

async function materializeOne(
  input: MaterializeExtensionsInput,
  creds: ExtensionDownloadCredentialsResponse,
  ext: BrowserExtensionSummary,
  dir: string,
): Promise<void> {
  if (await isMaterialized(dir)) {
    // 命中即 touch：TTL GC 以 mtime 为活跃度依据
    const now = new Date()
    await utimes(dir, now, now).catch(() => {})
    return
  }
  const bytes = await fetchPackageBytes(input.api, input.browserId, creds, ext)
  const actual = await sha256Hex(bytes)
  if (actual !== ext.sha256)
    throw new Error(`extension sha256 mismatch: expected ${ext.sha256}, got ${actual}`)
  await unpackToDir(bytes, dir, ext.sha256)
}

function materializeOnce(
  input: MaterializeExtensionsInput,
  creds: ExtensionDownloadCredentialsResponse,
  ext: BrowserExtensionSummary,
  dir: string,
): Promise<void> {
  const existing = inflight.get(dir)
  if (existing)
    return existing
  const task = materializeOne(input, creds, ext, dir).finally(() => inflight.delete(dir))
  inflight.set(dir, task)
  return task
}

export interface MaterializeExtensionsInput {
  api: ApiClient
  browserId: string
  cacheRoot: string
}

/** 返回按 sha 升序的扩展目录绝对路径（未登记扩展时为空数组）。 */
export async function materializeBrowserExtensions(
  input: MaterializeExtensionsInput,
): Promise<string[]> {
  const extensions = await input.api.listBrowserExtensions(input.browserId)
  if (extensions.length === 0)
    return []

  const creds = await input.api.requestExtensionDownloadCredentials(
    input.browserId,
    extensions.map(e => e.sha256),
  )

  const dirs: string[] = []
  for (const ext of extensions) {
    const dir = join(input.cacheRoot, ext.sha256)
    await materializeOnce(input, creds, ext, dir)
    dirs.push(dir)
  }

  // 缓存回收：只清过期目录，且不动本次要用的目录；失败不影响启动
  await pruneExtensionCache(input.cacheRoot, { keepDirs: dirs }).catch(() => {})
  return dirs.sort()
}

const CACHE_SHA_DIR_RE = /^[a-f0-9]{64}$/
const CACHE_TMP_DIR_RE = /^[a-f0-9]{64}\.tmp-[a-f0-9]+$/
/** 未使用的扩展版本目录保留 30 天；若仍被登记，下次启动会重新下载。 */
export const EXTENSION_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
const TMP_MAX_AGE_MS = 60 * 60 * 1000

export interface PruneExtensionCacheOptions {
  /** 本次启动正在使用的目录（绝对路径或目录名）。 */
  keepDirs?: string[]
  maxAgeMs?: number
  nowMs?: number
}

/**
 * 机器级扩展缓存回收（ADR-020 §5）：
 * - `<sha256>/` 超过 maxAgeMs 未使用（mtime）→ 删；
 * - `<sha256>.tmp-*` 解包残留超过 1h → 删；
 * - 其它目录不动。
 */
export async function pruneExtensionCache(
  cacheRoot: string,
  options: PruneExtensionCacheOptions = {},
): Promise<{ removed: string[] }> {
  const keep = new Set((options.keepDirs ?? []).map(dir => basename(dir)))
  const maxAgeMs = options.maxAgeMs ?? EXTENSION_CACHE_MAX_AGE_MS
  const nowMs = options.nowMs ?? Date.now()

  let entries
  try {
    entries = await readdir(cacheRoot, { withFileTypes: true })
  }
  catch {
    return { removed: [] }
  }

  const removed: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory())
      continue
    const isSha = CACHE_SHA_DIR_RE.test(entry.name)
    const isTmp = CACHE_TMP_DIR_RE.test(entry.name)
    if ((!isSha && !isTmp) || keep.has(entry.name))
      continue
    const info = await stat(join(cacheRoot, entry.name)).catch(() => null)
    if (!info)
      continue
    const ageMs = nowMs - info.mtimeMs
    if (ageMs < (isTmp ? TMP_MAX_AGE_MS : maxAgeMs))
      continue
    await rm(join(cacheRoot, entry.name), { recursive: true, force: true }).catch(() => {})
    removed.push(entry.name)
  }
  return { removed }
}
