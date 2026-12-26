import type { ElectronApplication, Locator, Page } from '@playwright/test'
import { launchDesktopApp, waitForHomePage } from '../helpers/electron-app.js'
import type { E2eRuntimeState } from '../helpers/runtime-state.js'
import { resolveRemoteNode } from './config.js'
import { launchRemoteNode } from './remote-node.js'

export interface E2eNode {
  kind: 'local' | 'remote'
  panel: Page
  /** 远端启用 cloakCdp 时：本机隧道端口（连接受管 CloakBrowser）。 */
  cloakCdpPort?: number
  /**
   * 统一点击：远端 CDP（尤其 Wayland/Electron）上 Playwright 的物理点击
   * 常卡在 actionability，改用 DOM click；本机保持真实点击。
   */
  click(locator: Locator): Promise<void>
  close(): Promise<void>
}

function domClick(locator: Locator): Promise<void> {
  return locator.evaluate(el => (el as HTMLElement).click())
}

export interface LocalNodeOptions {
  runtime: E2eRuntimeState
  cdpPort: number
  desktopRoot: string
  launcher?: 'fake' | 'real'
}

export async function launchLocalNode(options: LocalNodeOptions): Promise<E2eNode> {
  let app: ElectronApplication | undefined
  const panel = await (async () => {
    app = await launchDesktopApp({
      runtime: options.runtime,
      cdpPort: options.cdpPort,
      desktopRoot: options.desktopRoot,
      launcher: options.launcher ?? 'fake',
    })
    return waitForHomePage(app)
  })()

  return {
    kind: 'local',
    panel,
    click: async locator => locator.click(),
    async close() {
      await app?.close().catch(() => {})
    },
  }
}

export interface RemoteNodeOptions {
  /** 与编排端同账号的 token */
  accessToken: string
  /** 使用真实 CloakBrowser（默认远端走 fake launcher，仅验证控制面）。 */
  realLauncher?: boolean
  /** 打开受管浏览器 CDP 隧道，用于页面内容级断言。 */
  cloakCdp?: boolean
  /** 远端浏览器需要访问的编排机端口（反向转发）。 */
  reversePorts?: number[]
}

/**
 * 远端节点：优先环境变量，其次 e2e.config.local.json / e2e.config.json。
 * 见 docs/runbooks/e2e-two-node.md。
 */
export async function launchRemoteNodeFromConfig(options: RemoteNodeOptions): Promise<E2eNode> {
  const resolved = resolveRemoteNode()
  if (!resolved)
    throw new Error('No remote E2E node configured (E2E_REMOTE_SSH or e2e.config.local.json)')
  return launchResolvedRemote(resolved, options)
}

/** 按配置名启动远端（三端联动：ubuntu + macos）。 */
export async function launchRemoteNodeByName(
  nodeName: string,
  options: RemoteNodeOptions,
): Promise<E2eNode> {
  const resolved = resolveRemoteNode(nodeName)
  if (!resolved)
    throw new Error(`Remote E2E node "${nodeName}" not found in e2e.config.local.json`)
  return launchResolvedRemote(resolved, options)
}

async function launchResolvedRemote(
  resolved: NonNullable<ReturnType<typeof resolveRemoteNode>>,
  options: RemoteNodeOptions,
): Promise<E2eNode> {
  const { config, name } = resolved

  const node = await launchRemoteNode({
    ssh: config.ssh,
    repoPath: config.repoPath,
    // 默认走反向隧道 + 构建期地址；apiBaseUrl 仅用于覆盖（例如 prod 构建）
    apiBaseUrl: process.env.E2E_REMOTE_API_BASE_URL,
    apiPort: config.apiPort ?? 8787,
    sshKey: config.sshKey,
    machineId: config.machineId ?? `e2e-${name}-${Date.now()}`,
    // 未显式配置端口时由 harness 动态分配，避免 Chrome/旧进程占用
    cdpPort: config.cdpPort,
    localCdpPort: config.localCdpPort,
    settingsPath: config.settingsPath ?? '/tmp/mb-browser-e2e/settings.json',
    browsersDir: config.browsersDir ?? '/tmp/mb-browser-e2e/browsers',
    displayMode: config.display ?? 'xvfb',
    xdgRuntimeDir: config.xdgRuntimeDir,
    waylandDisplay: config.waylandDisplay,
    noSandbox: config.noSandbox === true,
    remotePathPrepend: config.pathPrepend,
    build: config.build === true,
    env: {
      ...config.env,
      // 远端默认 fake launcher；真实浏览器场景显式关闭
      ...(options.realLauncher ? { MB_BROWSER_E2E_FAKE_LAUNCHER: '0' } : {}),
    },
    cloakCdp: options.cloakCdp === true,
    reversePorts: options.reversePorts,
    accessToken: options.accessToken,
  })

  return {
    kind: 'remote',
    panel: node.panel,
    cloakCdpPort: node.cloakCdpPort,
    click: domClick,
    close: () => node.close(),
  }
}

/** @deprecated 使用 launchRemoteNodeFromConfig */
export const launchRemoteNodeFromEnv = launchRemoteNodeFromConfig
