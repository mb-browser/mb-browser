import type { BrowserPlatform } from './platform.js'
import type {
  BrowserLaunchConfig,
  ProxyProfileConfig,
  ProxyProfileKind,
} from './types.js'

/**
 * ADR-022：单 Browser 导出包格式。
 * 外层 manifest / license.key / runtime 是明文；profile、扩展、storageState、
 * 启动配置（含代理密钥）都在加密 payload 内。
 */

export const BROWSER_PACKAGE_FORMAT = 1
export const BROWSER_PACKAGE_MANIFEST_FILE = 'mb-browser-package.json'
export const BROWSER_PACKAGE_LICENSE_KEY_FILE = 'license.key'
export const BROWSER_PACKAGE_INSTALL_ROOT_FILE = 'data/.mb-install-root'
export const BROWSER_PACKAGE_DATA_DIR = 'data'
export const BROWSER_PACKAGE_PAYLOAD_DIR = 'data/.payload'
export const BROWSER_PACKAGE_FILES_DIR = 'data/.payload/files'
export const BROWSER_PACKAGE_INDEX_FILE = 'data/.payload/index.json.enc'
export const BROWSER_PACKAGE_PROFILE_DIR = 'browsers'
export const BROWSER_PACKAGE_EXTENSIONS_DIR = '.mb-extensions'
export const BROWSER_PACKAGE_LAUNCH_CONFIG_FILE = 'launch/config.json'
export const BROWSER_PACKAGE_STORAGE_STATE_FILE = 'auth/storage-state.json'
export const BROWSER_PACKAGE_RUN_MARKER = 'data/.mb-run'

export interface BrowserPackageRuntimeEntry {
  platform: BrowserPlatform
  version: string | null
  /** 相对包根的入口路径，例如 `runtime/cloakbrowser/chrome.exe`。 */
  entry: string
}

export interface BrowserPackageManifestV1 {
  format: typeof BROWSER_PACKAGE_FORMAT
  packageId: string
  browserId: string
  browserName: string
  createdAt: string
  source: {
    platform: BrowserPlatform
    /** 导出端应用 machineId；用于提示/审计，不作为硬绑定。 */
    machineId: string
    appVersion: string
    chromiumVersion: string | null
  }
  license: {
    id: string
    serverUrl: string
    maxLaunches: number | null
    expiresAt: string | null
    mode: 'strict' | 'lease'
    leaseSeconds: number
    leaseLaunches: number
  }
  payload: {
    algorithm: 'aes-256-gcm'
    indexFile: typeof BROWSER_PACKAGE_INDEX_FILE
    fileCount: number
    plaintextBytes: number
    ciphertextBytes: number
  }
  runtime: {
    cloakbrowser: BrowserPackageRuntimeEntry | null
    proxyCore: BrowserPackageRuntimeEntry | null
  }
  /**
   * 导出时根据启动配置算出的运行需求（不含密钥）。启动配置是加密的，
   * 组装脚本与启动预检（授权之前）只能靠它知道该包是否必须随带代理内核。
   */
  requirements: {
    /** core 档案或带认证的 SOCKS5：必须随带 mihomo。 */
    proxyCore: boolean
  }
  install: {
    /** ADR-022：首次启动写入安装根，之后移动即拒绝。 */
    pinned: true
  }
}

export interface BrowserPackagePayloadFileV1 {
  /** 相对 payload 根的解密后路径（统一 `/`）。 */
  path: string
  plaintextSha256: string
  plaintextBytes: number
  ciphertextBytes: number
}

export interface BrowserPackagePayloadIndexV1 {
  format: 1
  packageId: string
  files: BrowserPackagePayloadFileV1[]
}

/** 冻结的代理档案（含密钥）；只存在于加密 payload 内。 */
export interface BrowserPackageProxySnapshotV1 {
  kind: ProxyProfileKind
  config: ProxyProfileConfig
}

export interface BrowserPackageLaunchConfigV1 {
  format: 1
  /** 已解析完成的启动配置；不含绝对扩展路径与进程内 geo 标记。 */
  launch: Omit<BrowserLaunchConfig, 'extensionDirs' | 'geoLookupPending'>
  proxyProfile: BrowserPackageProxySnapshotV1 | null
  /** 相对 data 根的扩展目录，例如 `.mb-extensions/<sha256>`。 */
  extensionDirs: string[]
  sourcePlatform: BrowserPlatform
  sourceMachineId: string
}