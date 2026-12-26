import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '../fs/atomic-write.js'

export const PULL_PENDING_FILENAME = '.mb-pull-pending'

export interface PullPendingMarker {
  /** 中断的那次拉取的目标版本；标记不可读时为 null（仍视为未完成）。 */
  targetVersion: string | null
  startedAt: string | null
}

export function pullPendingPath(browserDir: string): string {
  return join(browserDir, PULL_PENDING_FILENAME)
}

/**
 * 只有 ENOENT 表示「没有未完成的拉取」。
 * 文件在但读不了 / 内容损坏时仍返回标记：把半应用的目录误判为干净，代价是把混合状态推成 head。
 */
export async function readPullPending(browserDir: string): Promise<PullPendingMarker | null> {
  let raw: string
  try {
    raw = await readFile(pullPendingPath(browserDir), 'utf8')
  }
  catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    // ENOTDIR：browserDir 本身还不存在 / 不是目录
    if (code === 'ENOENT' || code === 'ENOTDIR')
      return null
    return { targetVersion: null, startedAt: null }
  }
  try {
    const parsed = JSON.parse(raw) as Partial<PullPendingMarker>
    return {
      targetVersion: typeof parsed.targetVersion === 'string' ? parsed.targetVersion : null,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : null,
    }
  }
  catch {
    return { targetVersion: null, startedAt: null }
  }
}

/** 在第一次改动 browserDir 之前调用。 */
export async function writePullPending(browserDir: string, targetVersion: string): Promise<void> {
  await mkdir(browserDir, { recursive: true })
  const marker: PullPendingMarker = { targetVersion, startedAt: new Date().toISOString() }
  await writeFileAtomic(pullPendingPath(browserDir), `${JSON.stringify(marker)}\n`)
}

/** 影子落盘成功之后调用。 */
export async function clearPullPending(browserDir: string): Promise<void> {
  await rm(pullPendingPath(browserDir), { force: true })
}
