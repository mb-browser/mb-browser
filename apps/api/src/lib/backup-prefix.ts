import type { ObjectStore } from '../ports/object-store.js'

/**
 * 带时间戳的备份前缀：`<root><sanitized-iso>/`。数据库日备（D1 JSON / SQLite 快照）共用，
 * 保留期按前缀里的时间判断；解析不了的前缀（手工备份等）永不删除。
 */

export const BACKUP_RETAIN_MS = 30 * 24 * 60 * 60 * 1000

/** ISO 中 `:` / `.` 对部分对象存储不友好，统一换成 `-`。 */
export function stampedBackupPrefix(root: string, now: Date): string {
  return `${root}${now.toISOString().replace(/[:.]/g, '-')}/`
}

/** 将 `<root>{sanitized-iso}/` 解析回 epoch ms；无法解析则返回 null。 */
export function stampedBackupPrefixToMs(root: string, prefix: string): number | null {
  if (!prefix.startsWith(root))
    return null
  const match = prefix.slice(root.length).match(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3}Z)\/?$/)
  if (!match)
    return null
  const ms = Date.parse(`${match[1]}:${match[2]}:${match[3]}.${match[4]}`)
  return Number.isFinite(ms) ? ms : null
}

export function isExpiredStampedBackupPrefix(root: string, prefix: string, nowMs: number, retainMs: number = BACKUP_RETAIN_MS): boolean {
  const createdMs = stampedBackupPrefixToMs(root, prefix)
  return createdMs != null && nowMs - createdMs > retainMs
}

export async function listAllKeys(store: ObjectStore, prefix: string): Promise<string[]> {
  const keys: string[] = []
  let cursor: string | undefined
  do {
    const page = await store.list({ prefix, cursor, limit: 1000 })
    for (const obj of page.objects)
      keys.push(obj.key)
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return keys
}

/** root 下的一级备份前缀（按时间戳字典序，即时间顺序）。 */
export function backupPrefixesOf(root: string, keys: string[]): string[] {
  const prefixes = new Set<string>()
  for (const key of keys) {
    if (!key.startsWith(root))
      continue
    const rest = key.slice(root.length)
    const slash = rest.indexOf('/')
    if (slash > 0)
      prefixes.add(`${root}${rest.slice(0, slash + 1)}`)
  }
  return [...prefixes].sort()
}

/** 最新一份完成的备份（`manifest.json` 里 ok:true；两种日备都最后写它）。 */
async function latestCompleteBackup(store: ObjectStore, prefixes: string[]): Promise<string | null> {
  for (const prefix of [...prefixes].reverse()) {
    const manifest = await store.get(`${prefix}manifest.json`)
    if (!manifest)
      continue
    const parsed = await manifest.json<{ ok?: unknown }>().catch(() => null)
    if (parsed?.ok === true)
      return prefix
  }
  return null
}

/**
 * 删掉超过保留期的备份，但始终保留最新一份完成的备份：
 * 日备连续失败超过保留期时，按时间清理会把所有可用的备份删光。
 */
export async function pruneStampedBackups(store: ObjectStore, root: string, nowMs: number, retainMs: number = BACKUP_RETAIN_MS): Promise<{ deleted: number }> {
  const keys = await listAllKeys(store, root)
  const prefixes = backupPrefixesOf(root, keys)
  const keep = await latestCompleteBackup(store, prefixes)
  const expired = prefixes.filter(p => p !== keep && isExpiredStampedBackupPrefix(root, p, nowMs, retainMs))
  let deleted = 0
  for (const prefix of expired) {
    for (const key of keys.filter(k => k.startsWith(prefix))) {
      await store.delete(key)
      deleted++
    }
  }
  return { deleted }
}
