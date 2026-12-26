import { mkdir } from 'node:fs/promises'
import { create as tarCreate, extract as tarExtract } from 'tar'
import { shouldExcludeBrowserSyncPath } from './exclude-paths.js'

/**
 * 纯 Node 的 bundle tar/gzip 打包与解包，替代 shell 出系统 `tar`。
 * why：系统 tar 行为随环境漂移——GNU tar 把 Windows 盘符 `C:` 解析成远程主机，
 * 且 PATH 上 Git Bash 的 GNU tar 与 Windows 自带 bsdtar 会解析到不同二进制；
 * 纯 JS 实现让三平台（含跨 shell）行为一致。
 *
 * 解包须兼容三种来源的 bundle（tar v7 读取器均支持）：
 * - 旧客户端 GNU tar 产物（`./` 前缀、目录项、GNU 长文件名）
 * - bsdtar / PAX 产物（macOS 默认格式）
 * - Worker 端 `apps/api/src/lib/tar-gzip.ts` 手写 ustar（无目录项、prefix 拆分）
 */

/** tar 条目路径（`./Default/Cache`、`Default/Cache/`）→ 是否保留。 */
function keepEntry(entryPath: string): boolean {
  const rel = entryPath.replace(/\\/g, '/').replace(/^\.\/?/, '')
  return rel === '' || !shouldExcludeBrowserSyncPath(rel)
}

/**
 * 全量打包 browserDir。与 manifest 共用 `shouldExcludeBrowserSyncPath`，
 * 缓存、Singleton*、`.mb-sync-state.json`、`.proxy-core/` 等运行期文件不进 bundle。
 */
export async function createBundleTarGzip(browserDir: string, tarPath: string): Promise<void> {
  await tarCreate({
    cwd: browserDir,
    file: tarPath,
    gzip: true,
    filter: path => keepEntry(path),
    // portable：正斜杠路径、省略 uid/gid/uname/gname 与 atime/ctime、mode 归一化，
    // 保证三平台产出的归档字节语义一致
    portable: true,
  }, ['.'])
}

/**
 * 解包 bundle 到 browserDir（目录不存在则创建）。
 * 旧客户端打的 bundle 可能带着排除路径（旧影子、代理配置、隔离 Cookie、缓存），
 * 解包时跳过它们——既不落盘，也不会覆盖本机同名的运行期文件。
 */
export async function extractBundleTarGzip(tarPath: string, browserDir: string): Promise<void> {
  await mkdir(browserDir, { recursive: true })
  await tarExtract({
    cwd: browserDir,
    file: tarPath,
    filter: path => keepEntry(path),
  })
}
