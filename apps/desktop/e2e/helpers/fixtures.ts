import { PROTOCOL_HEADERS } from './api.js'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { buildBrowserManifest, saveLocalSyncState } from '@mb-browser/core'

export interface SeedLocalStateOptions {
  browsersDir: string
  browserId: string
  /** 本地 baseline 对应的云端版本 */
  version: string
  /** baseline 里的文件（relPath → 内容） */
  files: Record<string, string>
  /** baseline 之后写入的未上传改动（不进入 .mb-sync-state 的 files） */
  dirtyFiles?: Record<string, string>
}

/**
 * 直接构造本地同步状态，避免为了造数据跑一遍「启动→停止」。
 * 写入的文件会参与 manifest；dirtyFiles 只落盘，制造 pending 改动。
 */
export async function seedLocalState(options: SeedLocalStateOptions): Promise<void> {
  const { browsersDir, browserId, version, files, dirtyFiles = {} } = options
  const browserDir = join(browsersDir, browserId)

  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(browserDir, relPath)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content)
  }

  const manifest = await buildBrowserManifest(browserDir)
  await saveLocalSyncState(browserDir, {
    version,
    lastFullVersion: version,
    lastFullAt: null,
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 0,
    postponeFullDeltasRemaining: 0,
    files: manifest,
    updatedAt: new Date().toISOString(),
  })

  for (const [relPath, content] of Object.entries(dirtyFiles)) {
    const abs = join(browserDir, relPath)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content)
  }
}

export interface SeedRemoteHeadOptions {
  apiBaseUrl: string
  token: string
  browserId: string
  parentVersion: string | null
  /** head 前进后的版本号；默认按时间生成 */
  version?: string
  /** 为空即可满足「head 前进」的冲突场景（不物化） */
  files?: Record<string, { hash: string, size: number }>
  /** 需要真正可物化时提供文件内容：helper 会先上传对象再把 hash/size 写进 manifest */
  contents?: Record<string, string>
  force?: boolean
}

/** 通过 API push 一个 full 版本，推进远端 head。 */
export async function seedRemoteHead(options: SeedRemoteHeadOptions): Promise<{ version: string }> {
  const {
    apiBaseUrl,
    token,
    browserId,
    parentVersion,
    // 服务端要求 version 为 UUID
    version = randomUUID(),
    files = {},
    contents = {},
    force = false,
  } = options
  const manifestFiles: Record<string, { hash: string, size: number }> = { ...files }
  // 写同步数据需持锁——fixture 扮演另一台机器的实例，push 前持锁、结束后释放
  const instanceId = `e2e-seed-${randomUUID()}`
  const lockCall = async (path: string, ttlSeconds?: number) => fetch(`${apiBaseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...PROTOCOL_HEADERS, Authorization: `Bearer ${token}` },
    body: JSON.stringify({ browserId, instanceId, ...(ttlSeconds ? { ttlSeconds } : {}) }),
  })
  const acquired = await lockCall('/api/sync/lock/acquire', 120)
  if (!acquired.ok)
    throw new Error(`seedRemoteHead lock acquire failed: ${acquired.status} ${await acquired.text().catch(() => '')}`)
  try {

    for (const [relPath, content] of Object.entries(contents)) {
      const bytes = new TextEncoder().encode(content)
      const hash = createHash('sha256').update(bytes).digest('hex')
      const upload = await fetch(`${apiBaseUrl}/api/browsers/${browserId}/sync/objects/${hash}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          ...PROTOCOL_HEADERS,
          'Authorization': `Bearer ${token}`,
          'X-Instance-Id': instanceId,
        },
        body: bytes,
      })
      if (!upload.ok)
        throw new Error(`seedRemoteHead object upload failed: ${upload.status} ${await upload.text().catch(() => '')}`)
      manifestFiles[relPath] = { hash, size: bytes.byteLength }
    }

    const now = new Date().toISOString()
    const res = await fetch(
      `${apiBaseUrl}/api/browsers/${browserId}/sync/push${force ? '?force=1' : ''}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...PROTOCOL_HEADERS,
          'Authorization': `Bearer ${token}`,
          'X-Instance-Id': instanceId,
        },
        body: JSON.stringify({
          version,
          parentVersion,
          type: 'full',
          browserId,
          lastFullVersion: version,
          lastFullAt: now,
          deltaBytesSinceLastFull: 0,
          deltaCountSinceLastFull: 0,
          uploadedBytes: 0,
          createdAt: now,
          files: manifestFiles,
          deleted: [],
        }),
      },
    )
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`seedRemoteHead failed: ${res.status} ${body}`)
    }
    return { version }
  }
  finally {
    await lockCall('/api/sync/lock/release').catch(() => {})
  }
}

/** 读取当前 head 版本号（fixture 前置）。 */
export async function readHeadVersion(
  apiBaseUrl: string,
  token: string,
  browserId: string,
): Promise<string> {
  const res = await fetch(`${apiBaseUrl}/api/browsers/${browserId}/sync/head`, {
    headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${token}` },
  })
  if (!res.ok)
    throw new Error(`readHeadVersion failed: ${res.status}`)
  const head = await res.json() as { version?: string }
  if (!head.version)
    throw new Error('readHeadVersion: head has no version')
  return head.version
}
