import { readFileSync } from 'node:fs'

// 支持平台矩阵（见 docs/product.md「支持平台」）：
// darwin-arm64（macOS M 系列）/ win-x64（Windows x86_64）/ linux-x64、linux-arm64（Ubuntu 系列）。
// 不在范围的平台：启动 / 安装时检测 → 提示 → 强制退出，无兼容模式。

/** 支持矩阵里的 4 个 target。 */
export type SupportedPlatformTarget = 'darwin-arm64' | 'win-x64' | 'linux-x64-ubuntu' | 'linux-arm64-ubuntu'

export type UnsupportedPlatformReason =
  | 'intel-mac' // Intel Mac（darwin-x64）
  | 'win-arm64' // Windows ARM64
  | 'non-ubuntu-distro' // 非 Ubuntu 系发行版
  | 'os-release-unavailable' // 读不到 os-release，无法确认 Ubuntu 系
  | 'unsupported-platform' // 其余（32 位、未知平台等）

export type PlatformSupportResult =
  | { supported: true; target: SupportedPlatformTarget }
  | {
      supported: false
      reason: UnsupportedPlatformReason
      platform: NodeJS.Platform
      arch: string
      /** 仅非 Ubuntu 系发行版时携带 */
      distroId?: string
      distroLike?: string[]
    }

/** 解析 os-release 文本（KEY=VALUE，成对引号剥离）；空文本或缺 ID 返回 null。 */
export function parseOsRelease(text: string | null | undefined): { id: string, idLike: string[] } | null {
  if (!text)
    return null
  let id: string | undefined
  let idLike: string[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#'))
      continue
    const eq = line.indexOf('=')
    if (eq <= 0)
      continue
    const key = line.slice(0, eq)
    let value = line.slice(eq + 1).trim()
    const quoted = value.length >= 2
      && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith('\'') && value.endsWith('\'')))
    if (quoted)
      value = value.slice(1, -1)
    if (key === 'ID')
      id = value
    else if (key === 'ID_LIKE')
      idLike = value.split(/\s+/).filter(Boolean)
  }
  if (!id)
    return null
  return { id, idLike }
}

/** 按支持矩阵评估；环境读取与判定分离，便于注入测试。 */
export function evaluatePlatformSupport(input: {
  platform: NodeJS.Platform
  arch: string
  /** 仅 linux 需要：os-release 文本；null 表示两个标准位置都读不到 */
  osReleaseText?: string | null
}): PlatformSupportResult {
  const { platform, arch } = input

  if (platform === 'darwin') {
    return arch === 'arm64'
      ? { supported: true, target: 'darwin-arm64' }
      : { supported: false, reason: arch === 'x64' ? 'intel-mac' : 'unsupported-platform', platform, arch }
  }

  if (platform === 'win32') {
    return arch === 'x64'
      ? { supported: true, target: 'win-x64' }
      : { supported: false, reason: arch === 'arm64' ? 'win-arm64' : 'unsupported-platform', platform, arch }
  }

  if (platform === 'linux') {
    if (arch !== 'x64' && arch !== 'arm64')
      return { supported: false, reason: 'unsupported-platform', platform, arch }

    const release = parseOsRelease(input.osReleaseText)
    if (!release)
      return { supported: false, reason: 'os-release-unavailable', platform, arch }

    // Ubuntu 系列口径：ID 或 ID_LIKE 含 ubuntu（放行 Kubuntu/Mint 等衍生，拒绝 Debian/Fedora/Arch 等）
    if (release.id === 'ubuntu' || release.idLike.includes('ubuntu')) {
      return {
        supported: true,
        target: arch === 'arm64' ? 'linux-arm64-ubuntu' : 'linux-x64-ubuntu',
      }
    }

    return {
      supported: false,
      reason: 'non-ubuntu-distro',
      platform,
      arch,
      distroId: release.id,
      distroLike: release.idLike,
    }
  }

  return { supported: false, reason: 'unsupported-platform', platform, arch }
}

/** 读取真实环境并评估（Desktop / CLI 启动入口用）。 */
export function detectPlatformSupport(): PlatformSupportResult {
  const osReleaseText = process.platform === 'linux' ? readOsRelease() : undefined
  return evaluatePlatformSupport({ platform: process.platform, arch: process.arch, osReleaseText })
}

function readOsRelease(): string | null {
  // os-release 标准位置：/etc/os-release，兼容 /usr/lib/os-release
  for (const releasePath of ['/etc/os-release', '/usr/lib/os-release']) {
    try {
      return readFileSync(releasePath, 'utf8')
    }
    catch {
      // 尝试下一个位置
    }
  }
  return null
}
