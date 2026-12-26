import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * 把 Electron crashReporter 落在本机的原生崩溃转储（minidump）带进**用户手动导出**的支持包。
 * 自动上传的诊断包不带 dump——minidump 含进程内存片段，只在用户主动导出并发送时提供。
 *
 * Crashpad 不把 dump 放在 `app.getPath('crashDumps')` 根目录：macOS / Linux 在 `completed/`、
 * `pending/`（以及写入中的 `new/`），Windows 在 `reports/`。这里扫描根目录与这些子目录（只下一层）。
 *
 * 限制（避免支持包过大）：
 * - 只取 `.dmp` / `.dump` 文件，按 mtime 从新到旧；
 * - 最多 {@link DIAGNOSTICS_CRASH_DUMP_LIMITS.maxFiles} 个；
 * - 单个超过 maxFileBytes 的跳过（不截断：截断的 dump 无法解析）；
 * - 合计不超过 maxTotalBytes。
 *
 * 不依赖 electron，便于单测。
 */
export interface CrashDumpLimits {
  maxFiles: number
  maxFileBytes: number
  maxTotalBytes: number
}

export const DIAGNOSTICS_CRASH_DUMP_LIMITS: CrashDumpLimits = {
  maxFiles: 3,
  maxFileBytes: 8 * 1024 * 1024,
  maxTotalBytes: 12 * 1024 * 1024,
}

export interface CrashDumpFile {
  name: string
  data: Buffer
  mtimeMs: number
}

export interface CrashDumpSelection {
  /** 选中的 dump（新 → 旧） */
  files: CrashDumpFile[]
  /** 未带上的文件及原因，写进 meta.json 便于排查 */
  skipped: string[]
}

const DUMP_NAME_RE = /\.(dmp|dump)$/i

/** Crashpad 的数据库子目录；`new/` 是正在写入的 dump，不完整，不收。 */
export const CRASHPAD_DUMP_SUBDIRS = ['completed', 'pending', 'reports'] as const

interface DumpCandidate {
  name: string
  path: string
  size: number
  mtimeMs: number
}

/** 列出某目录下的 dump 候选；`prefix` 是相对 dump 根目录的子目录名（用作包内文件名，避免重名）。 */
async function listDumpCandidates(dir: string, prefix: string): Promise<DumpCandidate[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  }
  catch {
    // 目录不存在（从未发生过原生崩溃 / 该平台没有这个子目录）
    return []
  }
  const candidates: DumpCandidate[] = []
  for (const name of names) {
    if (!DUMP_NAME_RE.test(name))
      continue
    const path = join(dir, name)
    try {
      const info = await stat(path)
      if (!info.isFile())
        continue
      candidates.push({ name: prefix ? `${prefix}/${name}` : name, path, size: info.size, mtimeMs: info.mtimeMs })
    }
    catch {
      // 读不到元信息的跳过
    }
  }
  return candidates
}

export async function selectRecentCrashDumps(
  dir: string,
  limits: CrashDumpLimits = DIAGNOSTICS_CRASH_DUMP_LIMITS,
): Promise<CrashDumpSelection> {
  const candidates = (await Promise.all([
    listDumpCandidates(dir, ''),
    ...CRASHPAD_DUMP_SUBDIRS.map(sub => listDumpCandidates(join(dir, sub), sub)),
  ])).flat()
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))

  const files: CrashDumpFile[] = []
  const skipped: string[] = []
  let totalBytes = 0
  for (const candidate of candidates) {
    if (files.length >= limits.maxFiles) {
      skipped.push(`${candidate.name}: max files reached`)
      continue
    }
    if (candidate.size === 0) {
      skipped.push(`${candidate.name}: empty`)
      continue
    }
    if (candidate.size > limits.maxFileBytes) {
      skipped.push(`${candidate.name}: too large (${candidate.size} bytes)`)
      continue
    }
    if (totalBytes + candidate.size > limits.maxTotalBytes) {
      skipped.push(`${candidate.name}: total budget exceeded`)
      continue
    }
    try {
      const data = await readFile(candidate.path)
      totalBytes += data.length
      files.push({ name: candidate.name, data, mtimeMs: candidate.mtimeMs })
    }
    catch {
      skipped.push(`${candidate.name}: unreadable`)
    }
  }
  return { files, skipped }
}
