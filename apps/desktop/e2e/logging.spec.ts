import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ChildProcess } from 'node:child_process'
import { expect, test } from '@playwright/test'
import { createBrowser, deleteBrowser, freshClientLogin, uniqueBrowserName, PROTOCOL_HEADERS } from './helpers/api.js'
import { launchDesktopApp, spawnDesktopProcess, waitForHomePage } from './helpers/electron-app.js'
import { allocateFreePort } from './helpers/ports.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')

test.describe.configure({ mode: 'serial' })

test.describe('logging diagnostics', () => {
  // 演练 2 的自动化等价：失败的 IPC 必须在 main stdout 留下 ipc.call.fail + traceId/channel，
  // 且 renderer 错误提示附带短 trace。
  test('failed browser launch logs ipc.call.fail with trace id', async () => {
    test.setTimeout(300_000)

    const runtime = await loadRuntimeState()
    const client = await freshClientLogin(runtime.apiBaseUrl)
    const browserName = uniqueBrowserName('e2e-logging')
    let browserId: string | undefined
    let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined

    async function api(path: string, init?: RequestInit) {
      const res = await fetch(`${runtime.apiBaseUrl}${path}`, {
        ...init,
        headers: { 'Content-Type': 'application/json', ...PROTOCOL_HEADERS, Authorization: `Bearer ${client.accessToken}`, ...(init?.headers ?? {}) },
      })
      return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null }
    }

    const stdout: string[] = []
    function attachStdout(proc: ChildProcess) {
      // console.error/warn（warn/error 级别日志）走 stderr，需两个流都收集
      for (const stream of [proc.stdout, proc.stderr]) {
        if (!stream)
          continue
        stream.setEncoding('utf8')
        stream.on('data', (chunk: string | Buffer) => stdout.push(String(chunk)))
      }
    }

    try {
      const created = await createBrowser(runtime.apiBaseUrl, client.accessToken, browserName)
      browserId = created.id

      // 模拟远端持有锁：本端 Start 必然失败（409 lock_held）
      const remoteInstanceId = 'e2e-logging-holder'
      const acquired = await api('/api/sync/lock/acquire', {
        method: 'POST',
        body: JSON.stringify({ browserId, instanceId: remoteInstanceId, ttlSeconds: 600 }),
      })
      expect(acquired.status).toBe(200)
      const heartbeat = await api('/api/instances/heartbeat', {
        method: 'POST',
        body: JSON.stringify({
          instanceId: remoteInstanceId,
          browserId,
          machineId: 'e2e-logging-machine',
          platform: 'win32',
          status: 'running',
          pid: 99998,
        }),
      })
      expect(heartbeat.status).toBe(200)

      await writeDesktopSettings(runtime, client)
      electronApp = await launchDesktopApp({
        runtime,
        cdpPort: await allocateFreePort(),
        desktopRoot,
        launcher: 'fake',
      })
      attachStdout(electronApp.process())

      const panel = await waitForHomePage(electronApp)
      const row = panel.getByTestId(`browser-row-${browserId}`)
      await expect(row.getByText(browserName)).toBeVisible({ timeout: 60_000 })

      await row.getByTestId('browser-start-button').click()

      // 等待失败落日志：main stdout 应出现结构化 ipc.call.fail（带 channel）与 core 的 launch.fail
      await expect.poll(() => stdout.join(''), { timeout: 60_000 }).toContain('"event":"ipc.call.fail"')
      const blob = stdout.join('')
      expect(blob).toContain('"channel":"browsers:launch"')
      expect(blob).toContain('"event":"browser.launch.fail"')

      // renderer 错误提示附带短 traceId
      const errorAlert = panel.getByTestId('action-error')
      await expect(errorAlert).toContainText(/trace/)
    }
    finally {
      await electronApp?.close().catch(() => {})
      if (browserId) {
        const fresh = await freshClientLogin(runtime.apiBaseUrl).catch(() => null)
        if (fresh) {
          // 先释放模拟锁再删，避免 delete 被 browser_in_use 挡住
          await fetch(`${runtime.apiBaseUrl}/api/sync/lock/release`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...PROTOCOL_HEADERS, Authorization: `Bearer ${fresh.accessToken}` },
            body: JSON.stringify({ browserId, instanceId: 'e2e-logging-holder' }),
          }).catch(() => {})
          await deleteBrowser(runtime.apiBaseUrl, fresh.accessToken, browserId).catch(() => {})
        }
      }
    }
  })

  // 演练 3：启动失败也要落日志——MB_BROWSER_E2E_INIT_FAIL 在完整初始化后强制抛错，
  // 验证 flush 后文件里能看到 desktop.init.fail，且进程非零退出。
  test('forced init failure logs desktop.init.fail and exits non-zero', async () => {
    test.setTimeout(120_000)

    const runtime = await loadRuntimeState()
    const client = await freshClientLogin(runtime.apiBaseUrl)
    await writeDesktopSettings(runtime, client)

    const userDataPath = join(runtime.fixtureDir, `init-fail-userdata-${Date.now()}`)
    // 启动即退出：用 spawn 等待退出码，避免 Playwright 在 CDP 会话关闭时报错。
    const proc = await spawnDesktopProcess({
      runtime,
      cdpPort: await allocateFreePort(),
      desktopRoot,
      launcher: 'fake',
      env: {
        MB_BROWSER_E2E_INIT_FAIL: '1',
        MB_BROWSER_E2E_USER_DATA_PATH: userDataPath,
      },
    })

    const exitCode = await new Promise<number>((resolve) => {
      proc.once('exit', (code) => {
        resolve(code ?? -1)
      })
    })

    // init catch 里 await flushAppLogs() 后才 app.exit(1)，所以退出后文件必须完整
    const logsDir = join(userDataPath, 'logs')
    const names = (await readdir(logsDir)).filter(name => name.startsWith('mb-browser-') && name.endsWith('.log'))
    expect(names.length).toBeGreaterThan(0)
    const content = (await Promise.all(
      names.map(async name => await readFile(join(logsDir, name), 'utf8')),
    )).join('\n')
    expect(content).toContain('desktop.init.fail')
    expect(content).toContain('event=desktop.init.fail')
    expect(exitCode).toBe(1)
  })
})
