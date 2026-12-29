import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import type { Browser } from '@mb-browser/shared'
import { createBrowser, deleteBrowser, freshClientLogin, uniqueBrowserName, PROTOCOL_HEADERS } from './helpers/api.js'
import { launchDesktopApp, waitForHomePage } from './helpers/electron-app.js'
import { readHeadVersion, seedLocalState, seedRemoteHead } from './helpers/fixtures.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')

test.describe.configure({ mode: 'serial' })

interface TestClient {
  accessToken: string
}

async function api(
  apiBaseUrl: string,
  client: TestClient,
  path: string,
  init?: RequestInit,
) {
  const res = await fetch(`${apiBaseUrl}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...PROTOCOL_HEADERS, Authorization: `Bearer ${client.accessToken}`,
      ...(init?.headers ?? {}),
    },
  })
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null }
}

async function listBrowsers(apiBaseUrl: string, client: TestClient): Promise<Browser[]> {
  const res = await api(apiBaseUrl, client, '/api/browsers')
  return (res.body as unknown as Browser[]) ?? []
}

async function stopIfRunning(
  panel: Awaited<ReturnType<typeof waitForHomePage>>,
  browserId: string,
): Promise<void> {
  const row = panel.getByTestId(`browser-row-${browserId}`)
  const stop = row.getByTestId('browser-stop-button')
  if (await stop.isVisible().catch(() => false)) {
    await stop.click().catch(() => {})
    await expect(row.getByTestId('browser-start-button')).toBeVisible({ timeout: 180_000 }).catch(() => {})
  }
}

test('sync conflict keep-local overwrites the remote head', async () => {
  test.setTimeout(300_000)

  const runtime = await loadRuntimeState()
  const browserName = uniqueBrowserName()
  let browserId: string | undefined
  let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined

  const client = await freshClientLogin(runtime.apiBaseUrl)
  const created = await createBrowser(runtime.apiBaseUrl, client.accessToken, browserName)
  browserId = created.id

  try {
    // 1) fixture 直写本地 baseline + 脏改动；再推进远端 head（无需真实启停）
    const base = await seedRemoteHead({
      apiBaseUrl: runtime.apiBaseUrl,
      token: client.accessToken,
      browserId,
      parentVersion: null,
      files: {},
    })
    await seedLocalState({
      browsersDir: runtime.browsersDir,
      browserId,
      version: base.version,
      files: { 'Default/Preferences': JSON.stringify({ e2e: true }) },
      dirtyFiles: { 'Default/Preferences': JSON.stringify({ e2e: true, marker: 'local-edit' }) },
    })
    const remote = await seedRemoteHead({
      apiBaseUrl: runtime.apiBaseUrl,
      token: client.accessToken,
      browserId,
      parentVersion: base.version,
    })

    await writeDesktopSettings(runtime, client)
    electronApp = await launchDesktopApp({
      runtime,
      cdpPort: 19_500 + Math.floor(Math.random() * 40),
      desktopRoot,
      launcher: 'fake',
    })
    const panel = await waitForHomePage(electronApp)
    const row = panel.getByTestId(`browser-row-${browserId}`)
    await expect(row.getByText(browserName)).toBeVisible({ timeout: 60_000 })

    // 2) 启动 → 冲突三选
    await row.getByTestId('browser-start-button').click()
    const dialog = panel.getByTestId('sync-conflict-dialog')
    await expect(dialog).toBeVisible({ timeout: 60_000 })

    // 5) 保留本机 → force full 上传并继续启动
    await panel.getByTestId('sync-conflict-keep-local').click()
    await expect(row.getByTestId('browser-stop-button')).toBeVisible({ timeout: 120_000 })

    const headAfter = (await api(runtime.apiBaseUrl, client, `/api/browsers/${browserId}/sync/head`)).body as { version?: string } | null
    expect(headAfter?.version).not.toBe(remote.version)
    expect(headAfter?.version).not.toBe(base.version)

    await stopIfRunning(panel, browserId)
  }
  finally {
    await electronApp?.close().catch(() => {})
    if (browserId) {
      const fresh = await freshClientLogin(runtime.apiBaseUrl).catch(() => null)
      if (fresh)
        await deleteBrowser(runtime.apiBaseUrl, fresh.accessToken, browserId).catch(() => {})
    }
  }
})

test('sync conflict fork creates an independent browser and starts it', async () => {
  test.setTimeout(300_000)

  const runtime = await loadRuntimeState()
  const browserName = uniqueBrowserName()
  let browserId: string | undefined
  let forkId: string | undefined
  let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined

  const client = await freshClientLogin(runtime.apiBaseUrl)
  const created = await createBrowser(runtime.apiBaseUrl, client.accessToken, browserName)
  browserId = created.id

  try {
    await writeDesktopSettings(runtime, client)
    electronApp = await launchDesktopApp({
      runtime,
      cdpPort: 19_540 + Math.floor(Math.random() * 40),
      desktopRoot,
      launcher: 'fake',
    })
    const panel = await waitForHomePage(electronApp)
    const row = panel.getByTestId(`browser-row-${browserId}`)
    await expect(row.getByText(browserName)).toBeVisible({ timeout: 60_000 })

    // fork 需要源 Browser 有云端 bundle：先用一次 fake 启停生成
    await row.getByTestId('browser-start-button').click()
    await expect(row.getByTestId('browser-stop-button')).toBeVisible({ timeout: 120_000 })
    await row.getByTestId('browser-stop-button').click()
    await expect(row.getByTestId('browser-start-button')).toBeVisible({ timeout: 180_000 })

    const baseVersion = await readHeadVersion(runtime.apiBaseUrl, client.accessToken, browserId)
    const prefsPath = join(runtime.browsersDir, browserId, 'Default', 'Preferences')
    const prefs = JSON.parse(await readFile(prefsPath, 'utf8')) as Record<string, unknown>
    await writeFile(prefsPath, JSON.stringify({ ...prefs, e2e_conflict_marker: 'fork-local' }))
    // 分叉语义是「保留本地数据」：源端本地放一份远端没有的根文件（fake launcher 不碰根文件），
    // 远端 head 里则放一份本地没有的根文件，用来验证副本继承的是本地而不是远端。
    const localMarkerPath = join(runtime.browsersDir, browserId, 'e2e-local-fork-marker.txt')
    await writeFile(localMarkerPath, 'from-local-fork')
    // clone 会校验 bundle 与 head 一致（bundle 落后时按版本清单就地物化）。
    // 推进远端 head 时必须带真实文件清单与对象，否则该版本以 bundle 为准、无法物化，clone 会 409 bundle_stale。
    const remote = await seedRemoteHead({
      apiBaseUrl: runtime.apiBaseUrl,
      token: client.accessToken,
      browserId,
      parentVersion: baseVersion,
      contents: {
        'Default/Preferences': JSON.stringify({ e2e_conflict_marker: 'fork-remote' }),
        'e2e-remote-marker.txt': 'from-remote-head',
      },
    })

    await row.getByTestId('browser-start-button').click()
    await expect(panel.getByTestId('sync-conflict-dialog')).toBeVisible({ timeout: 60_000 })
    await panel.getByTestId('sync-conflict-fork').click()

    // 副本出现且名称带分叉时间戳（文案随运行 locale：中文「（分叉 」/ 英文「(fork 」）
    const forkNamePattern = /(（分叉 |\(fork )\d{4}-/
    await expect.poll(async () => {
      const list = await listBrowsers(runtime.apiBaseUrl, client)
      return list.find(item => item.id !== browserId && forkNamePattern.test(item.name))?.id ?? null
    }, { timeout: 90_000 }).not.toBeNull()

    const list = await listBrowsers(runtime.apiBaseUrl, client)
    forkId = list.find(item => item.id !== browserId && forkNamePattern.test(item.name))?.id
    expect(forkId).toBeTruthy()

    const forkRow = panel.getByTestId(`browser-row-${forkId}`)
    await expect(forkRow.getByTestId('browser-stop-button')).toBeVisible({ timeout: 120_000 })

    // 分叉副本继承源端本地数据（含远端没有的本地根文件），不会把远端 head 的独有文件带进来
    const forkLocalMarker = await readFile(join(runtime.browsersDir, forkId!, 'e2e-local-fork-marker.txt'), 'utf8')
    expect(forkLocalMarker).toBe('from-local-fork')
    await expect(access(join(runtime.browsersDir, forkId!, 'e2e-remote-marker.txt'))).rejects.toThrow()

    // 原 Browser 保持未运行，本地脏改动（含本地根文件）与远端 head 都没有被分叉流程改动
    await expect(row.getByTestId('browser-start-button')).toBeVisible()
    expect(await readFile(localMarkerPath, 'utf8')).toBe('from-local-fork')
    const sourcePrefs = JSON.parse(await readFile(prefsPath, 'utf8')) as Record<string, unknown>
    expect(sourcePrefs.e2e_conflict_marker).toBe('fork-local')
    const sourceHead = (await api(runtime.apiBaseUrl, client, `/api/browsers/${browserId}/sync/head`)).body as { version?: string } | null
    expect(sourceHead?.version).toBe(remote.version)

    await stopIfRunning(panel, forkId!)
  }
  finally {
    await electronApp?.close().catch(() => {})
    const fresh = await freshClientLogin(runtime.apiBaseUrl).catch(() => null)
    if (fresh) {
      for (const id of [forkId, browserId]) {
        if (id)
          await deleteBrowser(runtime.apiBaseUrl, fresh.accessToken, id).catch(() => {})
      }
    }
  }
})
