import { detectPlatformSupport } from '@mb-browser/core'
import type { RuntimeComponentStatus, RuntimeEnvironmentStatus } from '@mb-browser/shared'
import { inspectCloakBrowserBinary } from './cloak-browser-bin.js'
import { inspectProxyCoreBinary } from './proxy-core-bin.js'

/**
 * 设置面板「本机运行环境状态」：两项内核各自走启动链的校验。
 * 本机不在支持矩阵内时（正常只有 E2E 放行才会走到这里），校验结果没有意义，直接标为平台不支持。
 */
export async function inspectRuntimeEnvironment(): Promise<RuntimeEnvironmentStatus> {
  const platform = `${process.platform}-${process.arch}`
  const support = detectPlatformSupport()
  let components: RuntimeComponentStatus[]
  if (!support.supported) {
    const detail = `platform ${platform} is outside the support matrix (${support.reason})`
    components = (['proxy_core', 'browser_core'] as const).map(id => ({
      id,
      state: 'unsupported',
      version: null,
      reason: 'platform_unsupported',
      detail,
      path: null,
    }))
  }
  else {
    components = [inspectProxyCoreBinary(), await inspectCloakBrowserBinary()]
  }
  return { platform, checkedAt: new Date().toISOString(), components }
}
