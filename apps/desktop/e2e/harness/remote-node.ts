import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { chromium, type Browser, type Page } from '@playwright/test'

/**
 * 优先使用 Windows 自带 OpenSSH：Git 的 MSYS ssh 会把 /run/user/... 等参数
 * 改写成 <drive>:/...，导致远端路径与环境变量全部失效。
 */
const SSH_BIN = process.env.E2E_SSH_BIN
  ?? (process.platform === 'win32'
    ? 'C:\\Windows\\System32\\OpenSSH\\ssh.exe'
    : 'ssh')

export interface RemoteNodeConfig {
  /** user@host */
  ssh: string
  /** 远端仓库根目录（含 apps/desktop） */
  repoPath: string
  /**
   * 远端可见的 Worker API 地址。
   * Desktop 启动时会覆写 apiBaseUrl 为构建期地址（dev = http://127.0.0.1:8787），
   * 因此默认通过本机 SSH 反向隧道 -R 8787 访问编排机 API。
   */
  apiBaseUrl?: string
  /** 编排机 API 端口（反向隧道远端端口），默认 8787 */
  apiPort?: number
  /** SSH 私钥路径 */
  sshKey?: string
  /** 远端机器标识（与本地节点不同） */
  machineId: string
  /** 远端 Electron 调试端口（只绑定回环）；省略时自动选择空闲端口 */
  cdpPort?: number
  /** 本机 SSH 隧道端口；省略时自动选择空闲端口 */
  localCdpPort?: number
  /** 远端 settings 与浏览器目录 */
  settingsPath: string
  browsersDir: string
  /**
   * 远端显示后端：
   * - xvfb（默认）：无桌面会话
   * - wayland：Ubuntu 桌面会话（需 WAYLAND_DISPLAY/XDG_RUNTIME_DIR）
   * - x11：已有 X 会话
   * - none：macOS/Windows 原生
   */
  displayMode?: 'xvfb' | 'wayland' | 'x11' | 'none'
  xdgRuntimeDir?: string
  waylandDisplay?: string
  /** VM 内 chrome-sandbox 权限未配置时需要（仅测试 VM） */
  noSandbox?: boolean
  /** 远端 PATH 前缀（Node 不在系统 PATH 时） */
  remotePathPrepend?: string
  /** 透传给远端 Electron 的额外环境变量 */
  env?: Record<string, string>
  /** 打开受管 CloakBrowser 的 CDP 调试端口并建 -L 隧道（供页面内容级断言）。 */
  cloakCdp?: boolean
  /** 远端浏览器需要访问的编排机端口（-R 反向转发，如本地探针页服务器）。 */
  reversePorts?: number[]
  /** 启动前在远端执行构建（shared/core/desktop） */
  build?: boolean
  /** 已有 token（与编排端同账号） */
  accessToken: string
}

export interface RemoteNode {
  panel: Page
  pid: number | null
  /** cloakCdp 启用时：本机侧隧道端口，连接受管 CloakBrowser 的 CDP。 */
  cloakCdpPort?: number
  close(): Promise<void>
}

function runSsh(
  ssh: string,
  command: string,
  options?: { input?: string, timeoutMs?: number, sshKey?: string },
): Promise<{ stdout: string, stderr: string, code: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(SSH_BIN, [
      ...(options?.sshKey ? ['-i', options.sshKey] : []),
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'ConnectTimeout=10',
      ssh,
      command,
    ], { stdio: ['pipe', 'pipe', 'pipe'] })

    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`ssh timed out: ${command}`))
    }, options?.timeoutMs ?? 60_000)

    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ stdout, stderr, code: code ?? -1 })
    })

    if (options?.input !== undefined)
      child.stdin.write(options.input)
    child.stdin.end()
  })
}

async function sshOrThrow(ssh: string, command: string, options?: { input?: string, timeoutMs?: number, sshKey?: string }): Promise<string> {
  const result = await runSsh(ssh, command, options)
  if (result.code !== 0)
    throw new Error(`ssh command failed (${result.code}): ${command}\n${result.stderr}`)
  return result.stdout
}

/** 远端 E2E 进程 PID 文件：启动前清理上一次崩溃/中断留下的 Electron。 */
const REMOTE_PID_FILE = '/tmp/mb-browser-e2e-node.pid'

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * 本机临时监听 :0 获取空闲端口，释放后交给 ssh -L。
 * 存在极小的 TOCTOU 窗口，但远小于固定端口被 Chrome/旧隧道长期占用的概率。
 */
function allocateLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => {
        if (port > 0)
          resolve(port)
        else
          reject(new Error('failed to allocate local tunnel port'))
      })
    })
  })
}

/** 仅在配置了 pathPrepend 时改写远端 PATH；未配置则沿用 SSH 会话自身的 PATH（与原生矩阵脚本一致）。 */
function remotePathExport(pathPrepend: string | undefined): string {
  return pathPrepend
    ? `export PATH=${shellQuote(pathPrepend)}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin; `
    : ''
}

/** 远端用 Node 在回环上监听 :0 获取空闲端口，避开 Chrome 9222 与残留 Electron。 */
async function allocateRemotePort(
  ssh: string,
  sshKey: string | undefined,
  pathPrepend: string | undefined,
): Promise<number> {
  const script = 'const net=require("node:net");const s=net.createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'
  const output = await sshOrThrow(
    ssh,
    `${remotePathExport(pathPrepend)}node -e ${shellQuote(script)}`,
    { sshKey },
  )
  const port = Number.parseInt(output.trim(), 10)
  if (!Number.isInteger(port) || port <= 0)
    throw new Error(`failed to allocate remote CDP port: ${output.trim() || '(empty output)'}`)
  return port
}

/**
 * 反向隧道端口预检。
 * Desktop 的 apiBaseUrl 是构建期固定地址，不能像 CDP 一样随意换端口；
 * 因此这里不自动改端口，而是在占用时给出明确的释放命令，避免静默连到错误服务。
 */
async function assertRemotePortFree(
  ssh: string,
  sshKey: string | undefined,
  pathPrepend: string | undefined,
  port: number,
): Promise<void> {
  const probe = [
    'if command -v ss >/dev/null 2>&1; then',
    `  ss -ltn 2>/dev/null | grep -qE "[:.]${port}[[:space:]]" && echo BUSY || echo FREE`,
    'elif command -v lsof >/dev/null 2>&1; then',
    `  lsof -nP -iTCP:${port} -sTCP:LISTEN >/dev/null 2>&1 && echo BUSY || echo FREE`,
    'else echo UNKNOWN; fi',
  ].join('\n')
  const status = (await sshOrThrow(
    ssh,
    `${remotePathExport(pathPrepend)}${probe}`,
    { sshKey },
  )).trim()
  if (status === 'BUSY') {
    throw new Error(
      `remote port ${port} is already in use; the reverse tunnel cannot start.\n`
      + `Release it on ${ssh} (ss -ltnp | grep ${port} or lsof -nP -iTCP:${port}) and retry.`,
    )
  }
}

/** 清理上一次 E2E 留下的 Electron（按 PID 文件，不扫描/误杀其他进程）。 */
async function cleanupRemoteProcess(ssh: string, sshKey?: string): Promise<void> {
  const command = [
    `if [ -f ${REMOTE_PID_FILE} ]; then`,
    `  p=$(cat ${REMOTE_PID_FILE} 2>/dev/null || true)`,
    '  if [ -n "$p" ]; then kill "$p" 2>/dev/null || true; pkill -P "$p" 2>/dev/null || true; fi',
    `  rm -f ${REMOTE_PID_FILE}`,
    'fi',
  ].join('\n')
  await runSsh(ssh, command, { sshKey }).catch(() => {})
}

/**
 * 远端调试端口被抢（分配后、Electron 绑定前）时，Chromium 会在日志里报
 * "Cannot start http server for devtools"；据此提前失败并换端口，而不是等满 90s。
 */
const CDP_PORT_CONFLICT_PATTERN = /Cannot start http server for devtools|Address already in use|Failed to bind|bind.*failed/i

async function isRemoteCdpPortConflict(ssh: string, sshKey?: string): Promise<boolean> {
  const result = await runSsh(ssh, 'tail -n 60 /tmp/mb-browser-e2e-node.log 2>/dev/null || true', {
    sshKey,
    timeoutMs: 10_000,
  })
  return CDP_PORT_CONFLICT_PATTERN.test(result.stdout)
}

/** 本机 ssh -L 绑定失败（端口在分配后被抢占）的 stderr 识别。 */
function isTunnelPortConflict(stderr: string): boolean {
  return /Address already in use|cannot listen to port|Could not request local forwarding|bind \[/i.test(stderr)
}

/**
 * 轮询 CDP /json/version：隧道本地端口先于远端 Electron 就绪，不能只看 TCP。
 * onProbe 用于在启动窗口内识别「调试端口绑定失败」，避免空等到 90s 超时。
 */
async function waitForCdpHttp(
  port: number,
  timeoutMs: number,
  onProbe?: () => Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastProbe = 0
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (res.ok)
        return
    }
    catch {
      // 继续等待
    }
    if (onProbe && Date.now() - lastProbe >= 2_000) {
      lastProbe = Date.now()
      if (await onProbe().catch(() => false))
        throw new Error(`CDP_PORT_CONFLICT: devtools port ${port} could not bind`)
    }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  throw new Error(`CDP endpoint 127.0.0.1:${port} not ready within ${timeoutMs}ms`)
}

function isControlPanelPage(url: string): boolean {
  return url.includes('index.html') && !url.includes('dash.cloudflare.com')
}

async function waitForControlPanel(browser: Browser, timeoutMs = 90_000): Promise<Page> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    for (const context of browser.contexts()) {
      for (const page of context.pages()) {
        if (isControlPanelPage(page.url()))
          return page
      }
    }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  const urls = browser.contexts().flatMap(context => context.pages().map(page => page.url())).join(', ')
  throw new Error(`Remote control panel not found. Pages: ${urls || '(none)'}`)
}

/**
 * 远端节点：SSH 启动 Electron（调试端口仅回环）+ 本机 SSH 隧道 + CDP。
 * 默认 fake launcher，双端逻辑测试不需要真实 Chromium；真实会话恢复仍在单端 real 层。
 */
export async function launchRemoteNode(config: RemoteNodeConfig): Promise<RemoteNode> {
  const {
    ssh,
    repoPath,
    apiPort = 8787,
    sshKey,
    machineId,
    settingsPath,
    browsersDir,
    accessToken,
  } = config
  const displayMode = config.displayMode ?? 'xvfb'
  // Desktop 启动会把 apiBaseUrl 覆写为构建期地址（dev=127.0.0.1:8787）；
  // 远端靠 -R 反向隧道把这个地址接到编排机 API。
  const apiBaseUrl = config.apiBaseUrl ?? `http://127.0.0.1:${apiPort}`

  // Git Bash/MSYS 会把环境变量里的 /home/... 改写成 <Git 安装目录>/home/...
  const normalizeRemotePath = (value: string): string => {
    const msys = value.match(/^[A-Za-z]:[\\/](?:[^\\/]+[\\/])*?Git([\\/].*)$/)
    return (msys ? msys[1] : value).replace(/\\/g, '/')
  }

  // 远端 HOME 显式解析：避免 $HOME 在不同 shell/SSH 环境下被错误展开
  const remoteHome = (await sshOrThrow(ssh, 'printf %s "$HOME"', { sshKey })).trim()
  const resolvedRepoPath = repoPath.startsWith('~/')
    ? `${remoteHome}/${repoPath.slice(2)}`
    : normalizeRemotePath(repoPath)
  const remoteSettingsPath = normalizeRemotePath(settingsPath)
  const remoteBrowsersDir = normalizeRemotePath(browsersDir)
  const pathPrepend = config.remotePathPrepend ? normalizeRemotePath(config.remotePathPrepend) : undefined

  // 受管 CloakBrowser 的 CDP：远端端口供浏览器监听，本机端口供 -L 隧道连接
  const cloakRemotePort = config.cloakCdp
    ? await allocateRemotePort(ssh, sshKey, pathPrepend)
    : undefined
  const cloakLocalPort = cloakRemotePort ? await allocateLocalPort() : undefined

  // 8787 是 Desktop 构建期地址，不能像 CDP 一样随意切换；占用时明确失败并给出释放命令。
  await assertRemotePortFree(ssh, sshKey, pathPrepend, apiPort)
  await cleanupRemoteProcess(ssh, sshKey)

  await sshOrThrow(ssh, `mkdir -p ${JSON.stringify(remoteBrowsersDir)} $(dirname ${JSON.stringify(remoteSettingsPath)})`, { sshKey })

  if (config.build) {
    await sshOrThrow(
      ssh,
      `cd ${JSON.stringify(resolvedRepoPath)} && pnpm --filter @mb-browser/shared build && pnpm --filter @mb-browser/core build && pnpm --filter @mb-browser/desktop build`,
      { timeoutMs: 10 * 60_000, sshKey },
    )
  }

  const settings = {
    apiBaseUrl,
    machineId,
    locale: 'en',
    accessToken,
  }
  await sshOrThrow(ssh, `cat > ${JSON.stringify(remoteSettingsPath)}`, {
    input: `${JSON.stringify(settings, null, 2)}\n`,
    sshKey,
  })

  const env: Record<string, string> = {
    MB_BROWSER_E2E: '1',
    MB_BROWSER_E2E_FAKE_LAUNCHER: '1',
    MB_BROWSER_E2E_FAST_TIMINGS: '1',
    MB_BROWSER_SETTINGS_PATH: remoteSettingsPath,
    MB_BROWSER_BROWSERS_DIR: remoteBrowsersDir,
    ...config.env,
  }
  if (cloakRemotePort)
    env.MB_BROWSER_E2E_CDP_PORT = String(cloakRemotePort)
  if (displayMode === 'wayland') {
    env.XDG_RUNTIME_DIR = normalizeRemotePath(config.xdgRuntimeDir ?? '/run/user/1000')
    env.WAYLAND_DISPLAY = config.waylandDisplay ?? 'wayland-0'
    // 受管 CloakBrowser 不带 ozone flag（headed），需要 XWayland：
    // 与 e2e-native-matrix 相同的探测策略（:0 + mutter Xwayland auth）。
    if (!config.env?.DISPLAY)
      env.DISPLAY = ':0'
    if (!config.env?.XAUTHORITY) {
      const auth = (await sshOrThrow(
        ssh,
        'ls /run/user/$(id -u)/.mutter-Xwaylandauth.* 2>/dev/null | head -1 || true',
        { sshKey },
      )).trim()
      if (auth)
        env.XAUTHORITY = normalizeRemotePath(auth)
    }
  }
  else if (displayMode === 'x11') {
    env.DISPLAY = config.env?.DISPLAY ?? ':0'
  }

  // 端口重试：显式配置视为用户固定端口，不自动替换；未配置时最多重试 3 次。
  const canRetryCdp = config.cdpPort === undefined
  const canRetryTunnel = config.localCdpPort === undefined
  const maxAttempts = canRetryCdp || canRetryTunnel ? 3 : 1
  let cdpPort = config.cdpPort ?? await allocateRemotePort(ssh, sshKey, pathPrepend)
  let localCdpPort = config.localCdpPort ?? await allocateLocalPort()
  let lastError: Error | undefined

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    console.log(`[e2e] remote node ${ssh}: attempt ${attempt}/${maxAttempts}, cdp=${cdpPort}, tunnel=${localCdpPort}, api=${apiPort}`)

    const electronArgs = [`--remote-debugging-port=${cdpPort}`]
    if (config.noSandbox)
      electronArgs.push('--no-sandbox')
    if (displayMode === 'wayland')
      electronArgs.push('--ozone-platform=wayland')

    const envPrefix = Object.entries(env)
      .map(([key, value]) => `${key}=${shellQuote(value)}`)
      .join(' ')
    const launcher = displayMode === 'xvfb' ? 'xvfb-run -a' : ''
    const launchParts = [launcher, './node_modules/.bin/electron', '.', ...electronArgs].filter(Boolean)

    // 远端脚本文件：避免 ssh 命令行的引号/换行/路径转换问题
    const startScript = [
      '#!/bin/sh',
      ...(pathPrepend ? [`export PATH=${pathPrepend}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`] : []),
      `cd ${shellQuote(`${resolvedRepoPath}/apps/desktop`)}`,
      `nohup env ${envPrefix} ${launchParts.join(' ')} > /tmp/mb-browser-e2e-node.log 2>&1 &`,
      `echo $! > ${REMOTE_PID_FILE}`,
      'echo $!',
    ].join('\n') + '\n'
    const startScriptPath = `/tmp/mb-browser-e2e-start-${Date.now()}-${attempt}.sh`

    // 先建隧道（-R 8787 必须早于远端 app 的首次 API 请求），再启动 Electron
    const tunnel = spawn(SSH_BIN, [
      '-N',
      ...(sshKey ? ['-i', sshKey] : []),
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ConnectTimeout=10',
      '-L', `${localCdpPort}:127.0.0.1:${cdpPort}`,
      ...(cloakLocalPort && cloakRemotePort
        ? ['-L', `${cloakLocalPort}:127.0.0.1:${cloakRemotePort}`]
        : []),
      // 远端 app 连 127.0.0.1:8787 → 反向转发到编排机 API
      '-R', `${apiPort}:127.0.0.1:${apiPort}`,
      // 远端浏览器访问编排机上的探针页等本地服务
      ...(config.reversePorts ?? []).flatMap(port => ['-R', `${port}:127.0.0.1:${port}`]),
      ssh,
    ], { stdio: ['ignore', 'ignore', 'pipe'] })

    let tunnelError = ''
    tunnel.stderr.on('data', (chunk) => { tunnelError += String(chunk) })

    const tunnelDeadline = Date.now() + 1_500
    while (Date.now() < tunnelDeadline && tunnel.exitCode === null)
      await new Promise(resolve => setTimeout(resolve, 100))
    if (tunnel.exitCode !== null) {
      tunnel.kill()
      const message = `SSH tunnel failed: ${tunnelError || `exit ${tunnel.exitCode}`}`
      if (canRetryTunnel && isTunnelPortConflict(tunnelError) && attempt < maxAttempts) {
        lastError = new Error(message)
        localCdpPort = await allocateLocalPort()
        continue
      }
      throw new Error(message)
    }

    await sshOrThrow(ssh, `cat > ${startScriptPath}`, { input: startScript, sshKey })
    const pidText = await sshOrThrow(ssh, `sh ${startScriptPath}`, { sshKey })
    const pid = Number.parseInt(pidText.trim().split(/\s+/).pop() ?? '', 10)

    try {
      await waitForCdpHttp(localCdpPort, 90_000, () => isRemoteCdpPortConflict(ssh, sshKey))
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${localCdpPort}`)
      const panel = await waitForControlPanel(browser)

      await panel.waitForLoadState('domcontentloaded')
      if (panel.url().includes('#/login'))
        throw new Error('Remote desktop opened login page — check remote settings seed')
      await panel.getByRole('heading', { name: /Browsers|浏览器/ }).waitFor({ timeout: 90_000 })

      let closed = false
      return {
        panel,
        pid: Number.isNaN(pid) ? null : pid,
        cloakCdpPort: cloakLocalPort,
        async close() {
          if (closed)
            return
          closed = true
          await panel.close().catch(() => {})
          await browser.close().catch(() => {})
          tunnel.kill()
          await cleanupRemoteProcess(ssh, sshKey)
        },
      }
    }
    catch (err) {
      tunnel.kill()
      await cleanupRemoteProcess(ssh, sshKey)
      const message = err instanceof Error ? err.message : String(err)
      lastError = err instanceof Error ? err : new Error(message)
      // 只有调试端口被抢才换端口；应用/登录/渲染失败重试也不会变好。
      if (message.includes('CDP_PORT_CONFLICT') && canRetryCdp && attempt < maxAttempts) {
        cdpPort = await allocateRemotePort(ssh, sshKey, pathPrepend)
        if (canRetryTunnel)
          localCdpPort = await allocateLocalPort()
        continue
      }
      throw new Error(`Remote node failed: ${message}\n${tunnelError}`)
    }
  }

  throw new Error(`Remote node failed after ${maxAttempts} attempts: ${lastError?.message ?? 'unknown'}`)
}
