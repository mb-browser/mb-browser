import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 托盘的两处判定容易退化：
 * 1) 「退出」文案随实例状态变化——正在同步时退出会打断同步，有实例在跑时退出会连带关掉浏览器；
 * 2) 平台差异——macOS 左键点图标开面板、Windows/Linux 用双击，不支持的平台干脆不建托盘。
 */

const platformRef = vi.hoisted(() => ({ value: 'darwin' }))

vi.mock('node:os', () => ({
  platform: () => platformRef.value,
}))

const fake = vi.hoisted(() => ({
  trays: [] as Array<{
    image: unknown
    tooltip: string
    contextMenu: unknown
    popUps: unknown[]
    handlers: Map<string, () => void>
    destroyed: boolean
  }>,
  buildFromTemplate: vi.fn((template: unknown) => template),
}))

vi.mock('electron', () => {
  class FakeTray {
    image: unknown
    tooltip = ''
    contextMenu: unknown
    popUps: unknown[] = []
    handlers = new Map<string, () => void>()
    destroyed = false

    constructor(image: unknown) {
      this.image = image
      fake.trays.push(this as never)
    }

    setToolTip(value: string) {
      this.tooltip = value
    }

    setContextMenu(menu: unknown) {
      this.contextMenu = menu
    }

    popUpContextMenu(menu: unknown) {
      this.popUps.push(menu)
    }

    on(event: string, handler: () => void) {
      this.handlers.set(event, handler)
    }

    destroy() {
      this.destroyed = true
    }
  }

  return {
    app: { quit: vi.fn() },
    Menu: { buildFromTemplate: fake.buildFromTemplate },
    nativeImage: {
      createFromPath: () => ({ isEmpty: () => true, setTemplateImage: vi.fn() }),
      createFromDataURL: () => ({ isEmpty: () => false, setTemplateImage: vi.fn() }),
    },
    Tray: FakeTray,
  }
})

const showMainWindow = vi.hoisted(() => vi.fn())
vi.mock('./window-manager.js', () => ({ showMainWindow }))

vi.mock('./locale.js', () => ({ tMain: (key: string) => key }))

async function loadTray(platform: string) {
  platformRef.value = platform
  vi.resetModules()
  return await import('./tray')
}

describe('tray quit label', () => {
  beforeEach(() => {
    fake.trays.length = 0
  })

  it('warns about interrupting a sync first', async () => {
    const { resolveTrayQuitLabelKey } = await loadTray('darwin')
    expect(resolveTrayQuitLabelKey([{ status: 'syncing' }])).toBe('tray.quitWaitSync')
    expect(resolveTrayQuitLabelKey([{ status: 'stopping' }])).toBe('tray.quitWaitSync')
  })

  it('prefers the sync warning when instances are both syncing and running', async () => {
    const { resolveTrayQuitLabelKey } = await loadTray('darwin')
    expect(
      resolveTrayQuitLabelKey([{ status: 'running' }, { status: 'syncing' }]),
    ).toBe('tray.quitWaitSync')
  })

  it('warns that quitting stops the browsers', async () => {
    const { resolveTrayQuitLabelKey } = await loadTray('darwin')
    expect(resolveTrayQuitLabelKey([{ status: 'running' }])).toBe('tray.quitStopsBrowsers')
    expect(resolveTrayQuitLabelKey([{ status: 'starting' }])).toBe('tray.quitStopsBrowsers')
  })

  it('falls back to the plain label when nothing is running', async () => {
    const { resolveTrayQuitLabelKey } = await loadTray('darwin')
    expect(resolveTrayQuitLabelKey([])).toBe('tray.quit')
    expect(resolveTrayQuitLabelKey([{ status: 'stopped' }])).toBe('tray.quit')
  })
})

describe('tray install', () => {
  beforeEach(() => {
    fake.trays.length = 0
    fake.buildFromTemplate.mockClear()
    showMainWindow.mockClear()
  })

  it('creates one tray with tooltip and context menu', async () => {
    const { installTray } = await loadTray('win32')
    const tray = installTray()

    expect(fake.trays).toHaveLength(1)
    expect(tray).not.toBeNull()
    expect(fake.trays[0].tooltip).toBe('tray.tooltip')
    expect(fake.buildFromTemplate).toHaveBeenCalledOnce()
  })

  it('opens the panel on left click on macOS and on double click elsewhere', async () => {
    const mac = await loadTray('darwin')
    mac.installTray()
    expect(fake.trays[0].handlers.has('click')).toBe(true)
    expect(fake.trays[0].handlers.has('double-click')).toBe(false)

    fake.trays.length = 0
    const win = await loadTray('win32')
    win.installTray()
    expect(fake.trays[0].handlers.has('double-click')).toBe(true)
    expect(fake.trays[0].handlers.has('click')).toBe(false)
  })

  it('shows the main window from the tray click handler', async () => {
    const { installTray } = await loadTray('darwin')
    installTray()
    fake.trays[0].handlers.get('click')?.()
    expect(showMainWindow).toHaveBeenCalled()
  })

  it('is idempotent — a second install returns the same tray', async () => {
    const { installTray } = await loadTray('win32')
    const first = installTray()
    const second = installTray()

    expect(second).toBe(first)
    expect(fake.trays).toHaveLength(1)
  })

  it('recreates the tray after destroy', async () => {
    const { installTray, destroyTray } = await loadTray('win32')
    const first = installTray()
    destroyTray()

    expect(fake.trays[0].destroyed).toBe(true)
    const second = installTray()
    expect(fake.trays).toHaveLength(2)
    expect(second).not.toBe(first)
  })

  it('returns null on platforms without a system tray', async () => {
    const { installTray } = await loadTray('freebsd')
    expect(installTray()).toBeNull()
    expect(fake.trays).toHaveLength(0)
  })

  it('does nothing on refresh before a tray exists', async () => {
    const { refreshTrayMenu } = await loadTray('win32')
    expect(() => refreshTrayMenu()).not.toThrow()
    expect(fake.buildFromTemplate).not.toHaveBeenCalled()
  })

  it('rebuilds the context menu on refresh', async () => {
    const { installTray, refreshTrayMenu } = await loadTray('win32')
    installTray()
    fake.buildFromTemplate.mockClear()

    refreshTrayMenu()
    expect(fake.buildFromTemplate).toHaveBeenCalledOnce()
  })

  it('does not pin a context menu on macOS — the menu pops up on right click', async () => {
    const mac = await loadTray('darwin')
    mac.installTray()

    // 挂了常驻菜单的话，左键会同时弹菜单又触发 click，面板和菜单一起冒出来
    expect(fake.trays[0].contextMenu).toBeUndefined()
    expect(fake.trays[0].handlers.has('right-click')).toBe(true)

    fake.trays[0].handlers.get('right-click')?.()
    expect(fake.trays[0].popUps).toHaveLength(1)
    expect(fake.buildFromTemplate).toHaveBeenCalledOnce()
  })

  it('skips the menu rebuild on macOS refresh', async () => {
    const mac = await loadTray('darwin')
    mac.installTray()
    fake.buildFromTemplate.mockClear()

    mac.refreshTrayMenu()
    expect(fake.buildFromTemplate).not.toHaveBeenCalled()
  })
})
