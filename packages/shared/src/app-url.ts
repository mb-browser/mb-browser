/**
 * Desktop 控制面板只信任应用自身页面——
 * 打包后是 renderer/index.html 的 file URL（允许 hash 路由），开发时是 electron-vite 开发服务器的 origin。
 * 用于 IPC 发送方校验与 will-navigate 拦截。
 */
export function isTrustedAppUrl(
  url: string,
  options: {
    devServerUrl: string | null
    rendererFileUrl: string
    /**
     * `process.platform`。win32 的文件系统不区分大小写，而期望值（pathToFileURL）保留进程启动时的盘符大小写，
     * Chromium 报告的 file URL 可能已把盘符规范化成大写；严格比较会拒绝所有 IPC。
     */
    platform?: string
  },
): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  }
  catch {
    return false
  }
  if (options.devServerUrl) {
    try {
      if (parsed.origin === new URL(options.devServerUrl).origin && parsed.protocol.startsWith('http'))
        return true
    }
    catch {
      // 忽略无效的开发服务器地址
    }
  }
  if (parsed.protocol !== 'file:')
    return false
  const expected = new URL(options.rendererFileUrl)
  if (parsed.search !== '')
    return false
  if (options.platform === 'win32')
    return parsed.pathname.toLowerCase() === expected.pathname.toLowerCase()
  return parsed.pathname === expected.pathname
}

/**
 * 打包后的应用不认开发服务器地址——否则设一个环境变量就能让控制面板加载并信任任意 http 页面。
 */
export function resolveDevServerUrl(input: { isPackaged: boolean, envUrl: string | undefined }): string | null {
  if (input.isPackaged)
    return null
  return input.envUrl || null
}
