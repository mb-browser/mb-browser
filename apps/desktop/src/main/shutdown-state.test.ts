import { afterEach, describe, expect, it, vi } from 'vitest'

interface FakeWindow {
  isDestroyed: () => boolean
  webContents: { isDestroyed: () => boolean, send: (channel: string) => void }
}

const windows: FakeWindow[] = []

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => windows },
}))

function fakeWindow(options: {
  destroyed?: boolean
  webContentsDestroyed?: boolean
  sendThrows?: boolean
} = {}): FakeWindow & { sent: string[] } {
  const sent: string[] = []
  return {
    sent,
    isDestroyed: () => options.destroyed === true,
    webContents: {
      isDestroyed: () => options.webContentsDestroyed === true,
      send: (channel: string) => {
        if (options.sendThrows)
          throw new Error('webContents was destroyed mid-send')
        sent.push(channel)
      },
    },
  }
}

/** 每次重新加载模块，让文件级的 `shuttingDown` 从 false 开始。 */
async function load() {
  vi.resetModules()
  return import('./shutdown-state.js')
}

afterEach(() => {
  windows.length = 0
})

describe('shutdown state', () => {
  it('starts as not shutting down', async () => {
    const state = await load()
    expect(state.isAppShuttingDown()).toBe(false)
  })

  it('marks shutdown and tells every live window', async () => {
    const a = fakeWindow()
    const b = fakeWindow()
    windows.push(a, b)
    const state = await load()

    state.markAppShuttingDown()

    expect(state.isAppShuttingDown()).toBe(true)
    expect(a.sent).toEqual(['app:shutting-down'])
    expect(b.sent).toEqual(['app:shutting-down'])
  })

  it('is idempotent — a second mark does not re-notify', async () => {
    const win = fakeWindow()
    windows.push(win)
    const state = await load()

    state.markAppShuttingDown()
    state.markAppShuttingDown()

    expect(win.sent).toEqual(['app:shutting-down'])
  })

  it('skips destroyed windows and destroyed webContents', async () => {
    const destroyed = fakeWindow({ destroyed: true })
    const deadContents = fakeWindow({ webContentsDestroyed: true })
    const live = fakeWindow()
    windows.push(destroyed, deadContents, live)
    const state = await load()

    state.markAppShuttingDown()

    expect(destroyed.sent).toEqual([])
    expect(deadContents.sent).toEqual([])
    expect(live.sent).toEqual(['app:shutting-down'])
  })

  it('survives a window that throws while sending', async () => {
    const throwing = fakeWindow({ sendThrows: true })
    const live = fakeWindow()
    windows.push(throwing, live)
    const state = await load()

    expect(() => state.markAppShuttingDown()).not.toThrow()
    expect(state.isAppShuttingDown()).toBe(true)
    expect(live.sent).toEqual(['app:shutting-down'])
  })

  it('unmarks on a refused quit and asks the renderer to resume', async () => {
    const win = fakeWindow()
    windows.push(win)
    const state = await load()
    state.markAppShuttingDown()

    state.unmarkAppShuttingDown()

    expect(state.isAppShuttingDown()).toBe(false)
    expect(win.sent).toEqual(['app:shutting-down', 'app:shutdown-cancelled'])
  })

  it('does not notify on unmark when nothing was marked', async () => {
    const win = fakeWindow()
    windows.push(win)
    const state = await load()

    state.unmarkAppShuttingDown()

    expect(state.isAppShuttingDown()).toBe(false)
    expect(win.sent).toEqual([])
  })
})
