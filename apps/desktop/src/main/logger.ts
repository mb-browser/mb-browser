import { createLogger } from '@mb-browser/shared'

const home = process.env.USERPROFILE ?? process.env.HOME ?? ''
const redactPaths = home ? [home, home.replace(/\\/g, '/')] : []

/** 主进程结构化 logger；console sink 由 app-log tee 落文件。 */
export const desktopLogger = createLogger({
  name: 'desktop',
  redactPaths,
})
