import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileAtomicSync } from '../fs/atomic-write.js'
import { createFileSettingsStoreSync, defaultConfigDir, defaultSettingsPath } from './file-store.js'
import type { AppSettings, SettingsStore } from './types.js'

/**
 * CLI 的登录会话单独存放在 `~/.mb-browser/cli-session.json`，不与 Desktop 共用。
 * 原因：
 * - 两个进程轮换同一个 refresh token 会互踢（重放会撤销整个会话）；
 * - `login --admin` 拿到的 admin 会话不应被 Desktop 拿去用。
 * `apiBaseUrl`、`machineId`、`locale` 等非会话设置仍写共用的 settings.json。
 */
const SESSION_KEYS = ['accessToken', 'refreshToken', 'accessTokenExpiresAt', 'username'] as const
type SessionKey = typeof SESSION_KEYS[number]
type CliSession = Partial<Pick<AppSettings, SessionKey>> & { audience?: 'admin' | 'client' }

export const CLI_SESSION_FILENAME = 'cli-session.json'

export function defaultCliSessionPath(): string {
  return join(defaultConfigDir(), CLI_SESSION_FILENAME)
}

/** `settings show` / `settings set` 共用：去掉 token，只报告是否存在。 */
export function redactSettings(settings: AppSettings): Omit<AppSettings, 'accessToken' | 'refreshToken'> & {
  hasAccessToken: boolean
  hasRefreshToken: boolean
} {
  const { accessToken, refreshToken, ...safe } = settings
  return {
    ...safe,
    hasAccessToken: Boolean(accessToken),
    hasRefreshToken: Boolean(refreshToken),
  }
}

export interface CliSettingsStore extends SettingsStore {
  getAudience: () => 'admin' | 'client'
  setAudience: (audience: 'admin' | 'client') => void
}

function readSession(path: string): CliSession {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as CliSession : {}
  }
  catch {
    // 不存在或损坏：视为未登录（会话可通过重新登录恢复，不必像 settings 那样保留现场）
    return {}
  }
}

function writeSession(path: string, session: CliSession): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileAtomicSync(path, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 })
}

export function createCliSettingsStore(paths: { settingsPath?: string, sessionPath?: string } = {}): CliSettingsStore {
  const sessionPath = paths.sessionPath ?? defaultCliSessionPath()
  const shared = createFileSettingsStoreSync(paths.settingsPath ?? defaultSettingsPath())

  function compose(): AppSettings {
    const base = shared.get()
    const session = readSession(sessionPath)
    const out: AppSettings = { ...base }
    // 共用文件里的会话字段属于 Desktop，CLI 一律不读
    for (const key of SESSION_KEYS)
      delete out[key]
    for (const key of SESSION_KEYS) {
      if (session[key] !== undefined)
        (out as unknown as Record<string, unknown>)[key] = session[key]
    }
    return out
  }

  return {
    get: compose,
    reload() {
      // 会话文件每次 get 都读盘；这里只需要让共用设置的缓存也跟上磁盘
      shared.reload?.()
      return compose()
    },
    clearSession(failedRefreshToken) {
      const current = readSession(sessionPath)
      // 并行的另一个 CLI 命令可能刚写入新 token：盘上的 refresh token 已不是失败的那个就不清
      if (failedRefreshToken !== undefined && current.refreshToken !== failedRefreshToken)
        return
      // 只动 CLI 自己的会话文件；共用 settings.json 里的非会话字段（如 diagnosticsUpload）属于 Desktop
      const { accessToken: _a, refreshToken: _r, accessTokenExpiresAt: _e, ...rest } = current
      writeSession(sessionPath, rest)
    },
    update(partial) {
      const sessionPart: Partial<Record<SessionKey, unknown>> = {}
      const sharedPart: Partial<AppSettings> = {}
      for (const [key, value] of Object.entries(partial)) {
        if ((SESSION_KEYS as readonly string[]).includes(key))
          sessionPart[key as SessionKey] = value
        else
          (sharedPart as Record<string, unknown>)[key] = value
      }
      if (Object.keys(sharedPart).length > 0)
        shared.update(sharedPart)
      if (Object.keys(sessionPart).length > 0) {
        // 写前重读再合并（与 settings.json 同一原则）
        const next: Record<string, unknown> = { ...readSession(sessionPath) }
        for (const [key, value] of Object.entries(sessionPart)) {
          if (value === undefined)
            delete next[key]
          else
            next[key] = value
        }
        writeSession(sessionPath, next as CliSession)
      }
      return compose()
    },
    getAudience: () => readSession(sessionPath).audience ?? 'client',
    setAudience(audience) {
      writeSession(sessionPath, { ...readSession(sessionPath), audience })
    },
  }
}
