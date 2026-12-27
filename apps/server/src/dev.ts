/**
 * `pnpm dev`：本地开发默认值后再进入正常入口。
 * 不用 `ENVIRONMENT=local …` 这种内联环境变量：Windows 上 pnpm 走 cmd.exe，不认这种写法。
 * 显式设置的环境变量优先。
 */
process.env.ENVIRONMENT ??= 'local'
process.env.MB_DATA_DIR ??= '.data'

await import('./main.js')

export {}
