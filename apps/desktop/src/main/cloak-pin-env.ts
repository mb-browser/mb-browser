import { BinariesLockError, cloakBrowserPinEnv, readBinariesLock } from './binaries-lock.js'

/**
 * 副作用模块：在 `cloakbrowser` 加载前按 binaries.lock.json 锁定浏览器版本。
 * 必须是 main/index.ts 的第一个 import，且打成独立 chunk（electron.vite.config.ts manualChunks）：
 * 库在模块加载时读取 `CLOAKBROWSER_DOWNLOAD_URL`，内联进 index.js 会晚于外部 import 求值。
 *
 * 读不到 lock 时不在这里报错：启动浏览器前的 verifyCloakBrowserBinary 会 fail-closed。
 */
try {
  const changes = cloakBrowserPinEnv(readBinariesLock(), `${process.platform}-${process.arch}`, process.env)
  Object.assign(process.env, changes)
  if (changes.CLOAKBROWSER_VERSION)
    console.log(`[cloakbrowser] pinned browser version ${changes.CLOAKBROWSER_VERSION}`)
  if (changes.CLOAKBROWSER_DOWNLOAD_URL)
    console.warn('[cloakbrowser] upstream build is unsigned; download uses same-origin SHA256SUMS, installed files are verified against binaries.lock.json before first launch')
}
catch (error) {
  if (!(error instanceof BinariesLockError))
    throw error
  console.warn(`[cloakbrowser] ${error.message}`)
}
