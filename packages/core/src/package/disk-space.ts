import { statfs } from 'node:fs/promises'

/** 解密 / 组包前的磁盘余量检查。 */
export const DISK_HEADROOM_BYTES = 64 * 1024 * 1024

export type FreeDiskBytes = (path: string) => Promise<number>

export async function defaultFreeDiskBytes(path: string): Promise<number> {
  const info = await statfs(path)
  return Number(info.bavail) * Number(info.bsize)
}

/** 明文大小 × 1.1 + 64 MiB。 */
export function requiredDiskBytes(plaintextBytes: number): number {
  return Math.ceil(Math.max(0, plaintextBytes) * 1.1) + DISK_HEADROOM_BYTES
}

/** 返回 null 表示无法获取（旧运行时 / 特殊文件系统），调用方不阻塞。 */
export async function readFreeDiskBytes(path: string, impl?: FreeDiskBytes): Promise<number | null> {
  try {
    return await (impl ?? defaultFreeDiskBytes)(path)
  }
  catch {
    return null
  }
}
