import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LoginResult } from './api.js'

export interface E2eRuntimeState {
  fixtureDir: string
  settingsPath: string
  browsersDir: string
  apiBaseUrl: string
  accessToken: string
  startedApi: boolean
  apiPid?: number
}

const STATE_FILE = join(fileURLToPath(new URL('..', import.meta.url)), '.runtime.json')

export async function loadRuntimeState(): Promise<E2eRuntimeState> {
  const raw = await readFile(STATE_FILE, 'utf8')
  return JSON.parse(raw) as E2eRuntimeState
}

/** 写入 Desktop 设置，让 Electron 与测试 API 客户端使用同一会话。 */
export async function writeDesktopSettings(
  runtime: E2eRuntimeState,
  login: LoginResult,
): Promise<void> {
  await writeFile(runtime.settingsPath, `${JSON.stringify({
    apiBaseUrl: runtime.apiBaseUrl,
    machineId: `e2e-desktop-${Date.now()}`,
    locale: 'en',
    accessToken: login.accessToken,
    refreshToken: login.refreshToken,
    accessTokenExpiresAt: login.expiresAt,
    username: login.username,
  }, null, 2)}\n`, 'utf8')
}
