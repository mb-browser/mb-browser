import { DEFAULT_LOG_PERSIST_LEVELS, parseLogLevels, type LogLevel } from '@mb-browser/shared'
import { getAppSetting } from './app-settings.js'

export const LOG_PERSIST_LEVELS_KEY = 'log_persist_levels'
/** 正常读到的缓存窗口；失败只缓存 10s，避免打爆 D1。 */
export const LOG_PERSIST_LEVELS_CACHE_MS = 60_000
export const LOG_PERSIST_LEVELS_FAIL_CACHE_MS = 10_000

let cache: { levels: LogLevel[], expiresAt: number } | null = null

export function resetLogPersistLevelsCache(): void {
  cache = null
}

/** env 优先于 D1：排障时可直接 LOG_PERSIST_LEVELS=info,warn,error 重启 Worker；全非法视为未配置。 */
export function envLogPersistLevels(): LogLevel[] | null {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
  const raw = proc?.env?.LOG_PERSIST_LEVELS?.trim()
  if (!raw)
    return null
  const levels = parseLogLevels(raw, [])
  return levels.length > 0 ? levels : null
}

export async function getLogPersistLevels(db: D1Database): Promise<LogLevel[]> {
  const fromEnv = envLogPersistLevels()
  if (fromEnv)
    return fromEnv

  const now = Date.now()
  if (cache && cache.expiresAt > now)
    return cache.levels

  try {
    const raw = await getAppSetting(db, LOG_PERSIST_LEVELS_KEY)
    const parsed = parseLogLevels(raw, [])
    const levels = parsed.length > 0 ? parsed : [...DEFAULT_LOG_PERSIST_LEVELS]
    cache = { levels, expiresAt: now + LOG_PERSIST_LEVELS_CACHE_MS }
    return levels
  }
  catch {
    cache = { levels: [...DEFAULT_LOG_PERSIST_LEVELS], expiresAt: now + LOG_PERSIST_LEVELS_FAIL_CACHE_MS }
    return [...DEFAULT_LOG_PERSIST_LEVELS]
  }
}
