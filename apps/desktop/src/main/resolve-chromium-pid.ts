import { resolveMainProcessPidForBrowserDir } from '@mb-browser/core'

/**
 * `launchPersistentContext` 隐藏 `browser()` 时，尽力获取 CloakBrowser 的 PID。
 *
 * 平台差异（PowerShell CIM / pgrep）统一收敛在 core 的 process-query，
 * 这里只保留 desktop 侧的调用入口。
 */
export async function resolveChromiumPidForBrowserDir(browserDir: string): Promise<number | null> {
  return resolveMainProcessPidForBrowserDir(browserDir)
}
