import { join } from 'node:path'
import { BrowserPackageError } from './manifest.js'

/**
 * 导出包壳（apps/standalone）的信任根配置。
 * 打包后（`app.isPackaged`）一律只用构建期注入的值：
 * - 许可公钥：否则可用环境变量换成自己的公钥，配合本地假许可服务绕过次数 / 到期 / 吊销；
 * - 许可服务 origin：manifest 里的 `license.serverUrl` 是包内未认证的明文，必须与之同源；
 * - 包根目录：不接受 `MB_PACKAGE_ROOT`。
 * 开发态（未打包）保留环境变量覆盖，便于本地调试。
 */
export interface ShellLicenseConfig {
  publicKey: string
  /** 允许的许可服务 origin；空串表示未配置。 */
  allowedServerOrigin: string
}

type Env = Record<string, string | undefined>

function pick(isPackaged: boolean, envValue: string | undefined, builtIn: string): string {
  if (!isPackaged && envValue?.trim())
    return envValue.trim()
  return builtIn.trim()
}

export function resolveShellLicenseConfig(input: {
  isPackaged: boolean
  env: Env
  builtIn: { publicKey: string, serverOrigin: string }
}): ShellLicenseConfig {
  return {
    publicKey: pick(input.isPackaged, input.env.MB_PACKAGE_LICENSE_PUBLIC_KEY, input.builtIn.publicKey),
    allowedServerOrigin: pick(input.isPackaged, input.env.MB_PACKAGE_LICENSE_SERVER_ORIGIN, input.builtIn.serverOrigin),
  }
}

export function resolveShellPackageRoot(input: {
  isPackaged: boolean
  env: Env
  resourcesPath: string
  cwd: string
}): string {
  if (input.isPackaged)
    return join(input.resourcesPath, 'package')
  return input.env.MB_PACKAGE_ROOT?.trim() || join(input.cwd, 'package')
}

/**
 * 运行时与代理内核的环境变量覆盖只在开发态有效。
 * 打包后的壳若接受它们，本机任何能设环境变量的程序都能让壳去下载运行时、或执行任意「代理内核」二进制。
 */
export function resolveShellRuntimeOverrides(input: { isPackaged: boolean, env: Env }): {
  /** 包内没有随带 CloakBrowser 运行时时是否允许联网下载。 */
  allowRuntimeDownload: boolean
  /** 包内没有随带代理内核时的回退二进制路径。 */
  proxyCoreBin: string | null
} {
  if (input.isPackaged)
    return { allowRuntimeDownload: false, proxyCoreBin: null }
  return { allowRuntimeDownload: true, proxyCoreBin: input.env.MB_PROXY_CORE_BIN?.trim() || null }
}

/**
 * manifest 中的许可服务地址必须与构建期注入的 origin 同源。
 * 打包构建缺少注入值时拒绝启动（fail closed）；开发态未配置则不校验。
 */
export function assertLicenseServerAllowed(serverUrl: string, allowedOrigin: string, isPackaged: boolean): void {
  if (!allowedOrigin) {
    if (isPackaged)
      throw new BrowserPackageError('license_server_not_allowed', 'This build is missing its license server origin.')
    return
  }
  let actual: string
  let expected: string
  try {
    actual = new URL(serverUrl).origin
    expected = new URL(allowedOrigin).origin
  }
  catch {
    throw new BrowserPackageError('license_server_not_allowed', 'The package license server URL is invalid.')
  }
  if (actual !== expected)
    throw new BrowserPackageError('license_server_not_allowed', `The package license server (${actual}) is not trusted by this build.`)
}
