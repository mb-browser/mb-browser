import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export type E2eDisplayMode = 'xvfb' | 'wayland' | 'x11' | 'none'

/** 单个远端节点的连接参数（可被同名环境变量覆盖）。 */
export interface E2eRemoteNodeConfig {
  /** user@host */
  ssh: string
  /** 远端仓库根目录 */
  repoPath: string
  /** dry-run 时用于选择矩阵分支；未填时按 Linux 处理 */
  os?: 'linux' | 'darwin'
  sshKey?: string
  display?: E2eDisplayMode
  xdgRuntimeDir?: string
  waylandDisplay?: string
  noSandbox?: boolean
  /** 远端 Node bin 目录（nvm/自装 Node 不在系统 PATH 时） */
  pathPrepend?: string
  apiPort?: number
  cdpPort?: number
  localCdpPort?: number
  settingsPath?: string
  browsersDir?: string
  machineId?: string
  /** 启动前在远端执行 shared/core/desktop 构建 */
  build?: boolean
}

export interface E2eConfigFile {
  /** 默认节点名；E2E_NODE 未设置时使用 */
  defaultNode?: string
  nodes: Record<string, E2eRemoteNodeConfig>
}

export interface ResolvedRemoteNode {
  name: string
  config: E2eRemoteNodeConfig
  source: 'env' | 'file'
}

const here = dirname(fileURLToPath(import.meta.url))
const e2eRoot = resolve(here, '..')

function numberOrUndefined(value: string | undefined): number | undefined {
  if (!value)
    return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** 读取 e2e.config.local.json（优先）或 e2e.config.json；E2E_CONFIG 可指定路径。 */
export function loadE2eConfig(): { config: E2eConfigFile, path: string } | null {
  const explicit = process.env.E2E_CONFIG?.trim()
  const candidates = [
    explicit,
    join(e2eRoot, 'e2e.config.local.json'),
    join(e2eRoot, 'e2e.config.json'),
  ].filter((item): item is string => Boolean(item))

  for (const path of candidates) {
    if (!existsSync(path))
      continue
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as E2eConfigFile
    if (!parsed?.nodes || typeof parsed.nodes !== 'object')
      throw new Error(`Invalid E2E config (missing "nodes"): ${path}`)
    return { config: parsed, path }
  }
  return null
}

/**
 * 解析远端节点：
 * 1) 指定 name：优先配置文件中的同名节点；环境变量模式仅在 name 与 E2E_NODE 匹配时可用
 * 2) 未指定：环境变量（E2E_REMOTE_SSH 等）优先，兼容 CI/临时用法
 * 3) 否则读 e2e.config.local.json / e2e.config.json，按 E2E_NODE 或 defaultNode 选择
 */
export function resolveRemoteNode(name?: string): ResolvedRemoteNode | null {
  if (name) {
    const loaded = loadE2eConfig()
    const config = loaded?.config.nodes?.[name]
    if (loaded && config)
      return { name, config, source: 'file' }
    if (process.env.E2E_REMOTE_SSH && name === (process.env.E2E_NODE ?? 'env')) {
      return {
        name,
        source: 'env',
        config: envRemoteConfig(),
      }
    }
    return null
  }

  if (process.env.E2E_REMOTE_SSH) {
    return {
      name: process.env.E2E_NODE ?? 'env',
      source: 'env',
      config: envRemoteConfig(),
    }
  }

  const loaded = loadE2eConfig()
  if (!loaded)
    return null

  const resolvedName = process.env.E2E_NODE ?? loaded.config.defaultNode ?? Object.keys(loaded.config.nodes)[0]
  if (!resolvedName)
    return null
  const config = loaded.config.nodes[resolvedName]
  if (!config)
    throw new Error(`E2E node "${resolvedName}" not found in ${loaded.path}`)
  return { name: resolvedName, config, source: 'file' }
}

function envRemoteConfig(): E2eRemoteNodeConfig {
  return {
    ssh: process.env.E2E_REMOTE_SSH ?? '',
    repoPath: process.env.E2E_REMOTE_REPO ?? '~/mb-browser',
    sshKey: process.env.E2E_REMOTE_SSH_KEY,
    display: (process.env.E2E_REMOTE_DISPLAY as E2eDisplayMode | undefined)
      ?? (process.env.E2E_REMOTE_XVFB === '0' ? 'wayland' : 'xvfb'),
    xdgRuntimeDir: process.env.E2E_REMOTE_XDG_RUNTIME_DIR,
    waylandDisplay: process.env.E2E_REMOTE_WAYLAND_DISPLAY,
    noSandbox: process.env.E2E_REMOTE_NO_SANDBOX === '1',
    pathPrepend: process.env.E2E_REMOTE_PATH_PREPEND,
    apiPort: numberOrUndefined(process.env.E2E_REMOTE_API_PORT),
    cdpPort: numberOrUndefined(process.env.E2E_REMOTE_CDP_PORT),
    localCdpPort: numberOrUndefined(process.env.E2E_REMOTE_LOCAL_CDP_PORT),
    settingsPath: process.env.E2E_REMOTE_SETTINGS_PATH,
    browsersDir: process.env.E2E_REMOTE_BROWSERS_DIR,
    machineId: process.env.E2E_REMOTE_MACHINE_ID,
    build: process.env.E2E_REMOTE_BUILD === '1',
  }
}

export function hasRemoteNodeConfig(name?: string): boolean {
  try {
    return resolveRemoteNode(name) !== null
  }
  catch {
    return false
  }
}
