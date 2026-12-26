import { createCliSettingsStore, createMbRuntime, type AppSettings } from '@mb-browser/core'

/**
 * CLI 的设置 / 会话入口。
 * - 会话存 `~/.mb-browser/cli-session.json`，不与 Desktop 共用 refresh token；
 * - runtime 带 settingsStore → access token 过期前自动 refresh 并写回会话文件。
 */
export const cliStore = createCliSettingsStore()

export function loadCliSettings(): AppSettings {
  return cliStore.get()
}

export function createCliRuntime(settings: AppSettings = cliStore.get()) {
  return createMbRuntime(settings, { settingsStore: cliStore, audience: cliStore.getAudience() })
}
