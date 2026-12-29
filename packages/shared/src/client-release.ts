/**
 * 客户端发布（GitHub Releases）相关的纯函数：Admin 下载卡片与 Desktop 新版本提示共用。
 */

const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/

/**
 * 构建变量 `VITE_RELEASES_REPO`（`owner/name`）。未设置或格式不对返回 null：
 * Admin 不显示下载区块，Desktop 不检查新版本（自建部署默认都关闭）。
 */
export function parseReleasesRepo(raw: string | undefined | null): string | null {
  const value = (raw ?? '').trim()
  if (!REPO_RE.test(value) || value.includes('..'))
    return null
  return value
}

/** 上游开源仓库：Admin 登录页的源码链接与下载区块默认值、Desktop 设置页「关于」。 */
export const SOURCE_REPO = 'mb-browser/mb-browser'

export function repoPageUrl(repo: string): string {
  return `https://github.com/${repo}`
}

const DOWNLOADS_OFF = new Set(['off', 'none', 'false', '0'])

/**
 * Admin 登录页「下载桌面客户端」用哪个仓库的 Release（构建变量 `VITE_RELEASES_REPO`）：
 * 未设置 → 上游仓库（官方安装包可连任意服务器地址，自建也能用）；`off` / `none` / `false` → 不显示；
 * 其余按 `owner/name` 解析，格式不对也不显示。Desktop 的新版本检查仍是「未设置即关闭」，见 parseReleasesRepo。
 */
export function resolveDownloadsRepo(raw: string | undefined | null): string | null {
  const value = (raw ?? '').trim()
  if (!value)
    return SOURCE_REPO
  if (DOWNLOADS_OFF.has(value.toLowerCase()))
    return null
  return parseReleasesRepo(value)
}

export function releasePageUrl(repo: string): string {
  return `https://github.com/${repo}/releases/latest`
}

/** GitHub REST：最新正式发布（不含 draft / prerelease）。 */
export function latestReleaseApiUrl(repo: string): string {
  return `https://api.github.com/repos/${repo}/releases/latest`
}

const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/

interface ParsedVersion {
  core: [number, number, number]
  prerelease: string | null
}

function parseVersion(raw: string): ParsedVersion | null {
  const match = VERSION_RE.exec(raw.trim())
  if (!match)
    return null
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ?? null,
  }
}

/**
 * 比较 `x.y.z`（可带 `v` 前缀与预发布后缀）。a 较新返回 1，较旧返回 -1，相同返回 0；
 * 任一方解析不了返回 null（调用方按「不提示」处理）。预发布只比是否存在，不细分顺序。
 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | null {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right)
    return null
  for (let i = 0; i < 3; i++) {
    if (left.core[i]! !== right.core[i]!)
      return left.core[i]! > right.core[i]! ? 1 : -1
  }
  if (left.prerelease === right.prerelease)
    return 0
  // 同一核心版本：正式版比预发布新
  if (left.prerelease === null)
    return 1
  if (right.prerelease === null)
    return -1
  return 0
}

export interface ClientRelease {
  /** 去掉 `v` 前缀的版本号 */
  version: string
  /** 该版本的 Release 页面，只会是 `https://github.com/<repo>/releases/...` */
  url: string
}

/**
 * 校验 GitHub `releases/latest` 响应。只接受本仓库的正式发布，
 * 页面地址不在 `https://github.com/<repo>/releases/` 下时退回 latest 页面，避免打开任意链接。
 */
export function parseLatestRelease(repo: string, body: unknown): ClientRelease | null {
  if (!body || typeof body !== 'object')
    return null
  const data = body as Record<string, unknown>
  if (data.draft === true || data.prerelease === true)
    return null
  const tag = typeof data.tag_name === 'string' ? data.tag_name.trim() : ''
  const parsed = parseVersion(tag)
  if (!parsed || parsed.prerelease)
    return null
  const version = tag.replace(/^v/, '')
  const htmlUrl = typeof data.html_url === 'string' ? data.html_url : ''
  const url = htmlUrl.startsWith(`https://github.com/${repo}/releases/`) ? htmlUrl : releasePageUrl(repo)
  return { version, url }
}

/** 有比当前更新、且用户没有忽略的版本时返回 true。 */
export function shouldNotifyUpdate(
  currentVersion: string,
  latest: ClientRelease | null,
  dismissedVersion?: string | null,
): boolean {
  if (!latest)
    return false
  if (dismissedVersion && compareVersions(latest.version, dismissedVersion) !== 1)
    return false
  return compareVersions(latest.version, currentVersion) === 1
}
