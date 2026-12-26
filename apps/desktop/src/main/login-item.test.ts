import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const setLoginItemSettings = vi.fn()

vi.mock('electron', () => ({
  app: { setLoginItemSettings },
}))

const originalPlatform = process.platform

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
}

async function load() {
  vi.resetModules()
  const module = await import('./login-item.js')
  return module.applyLaunchAtLogin
}

beforeEach(() => {
  setLoginItemSettings.mockReset()
  vi.unstubAllEnvs()
})

afterEach(() => {
  setPlatform(originalPlatform)
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('applyLaunchAtLogin', () => {
  it('uses openAsHidden on macOS', async () => {
    setPlatform('darwin')
    const apply = await load()

    apply(true)

    expect(setLoginItemSettings).toHaveBeenCalledWith({ openAtLogin: true, openAsHidden: true })
  })

  it('passes --background on Windows when enabled and nothing when disabled', async () => {
    setPlatform('win32')
    const apply = await load()

    apply(true)
    expect(setLoginItemSettings).toHaveBeenLastCalledWith({ openAtLogin: true, args: ['--background'] })

    apply(false)
    expect(setLoginItemSettings).toHaveBeenLastCalledWith({ openAtLogin: false, args: [] })
  })

  it('does nothing on Linux, where the API has no stable meaning', async () => {
    setPlatform('linux')
    const apply = await load()

    apply(true)

    expect(setLoginItemSettings).not.toHaveBeenCalled()
  })

  it('skips the OS call entirely under E2E', async () => {
    setPlatform('darwin')
    vi.stubEnv('MB_BROWSER_E2E', '1')
    const apply = await load()

    apply(true)

    expect(setLoginItemSettings).not.toHaveBeenCalled()
  })

  it('swallows failures instead of breaking startup', async () => {
    setPlatform('win32')
    const apply = await load()
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    setLoginItemSettings.mockImplementation(() => {
      throw new Error('registry locked')
    })

    expect(() => apply(true)).not.toThrow()
    expect(consoleError).toHaveBeenCalled()
  })
})
