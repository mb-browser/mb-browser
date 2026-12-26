/**
 * 登录页「下载客户端」区块：安装包固定文件名、下载链接与访客系统识别。
 *
 * 文件名必须与 `.github/workflows/release.yml` 上传到 Release 的固定名一致
 * （client-download.test.ts 会核对），这样 `releases/latest/download/<name>`
 * 永远指向最新版本，登录页不需要调用 GitHub API。
 */

export type DownloadPlatform = "macos" | "windows" | "linux";

export interface DownloadAsset {
  /** 下载按钮文案的 i18n 子键，例如 `dmg` → `shell.login.download.dmg` */
  labelKey: string;
  fileName: string;
}

export interface DownloadOption {
  platform: DownloadPlatform;
  assets: DownloadAsset[];
}

export const DOWNLOAD_OPTIONS: readonly DownloadOption[] = [
  {
    platform: "macos",
    assets: [{ labelKey: "dmg", fileName: "MB-Browser-macOS-arm64.dmg" }]
  },
  {
    platform: "windows",
    assets: [
      { labelKey: "exe", fileName: "MB-Browser-Windows-x64-setup.exe" }
    ]
  },
  {
    platform: "linux",
    assets: [
      { labelKey: "appImage", fileName: "MB-Browser-Linux-x64.AppImage" },
      { labelKey: "deb", fileName: "MB-Browser-Linux-x64.deb" }
    ]
  }
];

const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

/**
 * 构建变量 `VITE_RELEASES_REPO`（`owner/name`）。未设置或格式不对返回 null，
 * 登录页就不显示下载区块（自建部署默认不显示）。
 */
export function parseReleasesRepo(raw: string | undefined | null): string | null {
  const value = (raw ?? "").trim();
  if (!REPO_RE.test(value) || value.includes(".."))
    return null;
  return value;
}

export function releaseAssetUrl(repo: string, fileName: string): string {
  return `https://github.com/${repo}/releases/latest/download/${encodeURIComponent(fileName)}`;
}

export function releasePageUrl(repo: string): string {
  return `https://github.com/${repo}/releases/latest`;
}

/**
 * 按访客系统决定高亮哪个平台。优先 User-Agent Client Hints 的 platform，
 * 退回 userAgent；识别不了（手机、未知系统）返回 null，三个平台平等展示。
 */
export function detectDownloadPlatform(
  userAgent: string,
  uaDataPlatform?: string | null
): DownloadPlatform | null {
  const hint = (uaDataPlatform ?? "").toLowerCase();
  if (hint === "macos") return "macos";
  if (hint === "windows") return "windows";
  if (hint === "linux") return "linux";
  if (hint === "android" || hint === "ios" || hint === "chrome os")
    return null;

  const ua = userAgent.toLowerCase();
  // 移动端 UA 里也有 "linux" / "mac os x"，先排除
  if (/android|iphone|ipad|ipod|mobile/.test(ua)) return null;
  if (ua.includes("windows")) return "windows";
  if (ua.includes("macintosh") || ua.includes("mac os x")) return "macos";
  if (ua.includes("cros")) return null;
  if (ua.includes("linux") || ua.includes("x11")) return "linux";
  return null;
}
