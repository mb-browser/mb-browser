import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createLatestRequestGate,
  createSessionScopedRefresh,
  isLaunchSettled,
  shouldSendStopRequest,
  trailingDebounce,
} from './request-sequence.js'

describe('createLatestRequestGate', () => {
  it('only the latest request is current; older responses are stale', () => {
    const gate = createLatestRequestGate()
    const first = gate.begin()
    const second = gate.begin()
    expect(gate.isLatest(first)).toBe(false)
    expect(gate.isLatest(second)).toBe(true)
  })

  it('out-of-order responses: a slow older response cannot overwrite a newer one', async () => {
    const gate = createLatestRequestGate()
    let state = ''
    const load = async (value: string, delay: number) => {
      const ticket = gate.begin()
      await new Promise(resolve => setTimeout(resolve, delay))
      if (gate.isLatest(ticket))
        state = value
    }
    await Promise.all([load('old', 30), load('new', 5)])
    expect(state).toBe('new')
  })
})

describe('trailingDebounce', () => {
  afterEach(() => vi.useRealTimers())

  it('collapses a burst into one trailing call', async () => {
    vi.useFakeTimers()
    const fn = vi.fn()
    const debounced = trailingDebounce(fn, 150)
    for (let i = 0; i < 10; i++) {
      debounced()
      await vi.advanceTimersByTimeAsync(20)
    }
    expect(fn).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(150)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('cancel() drops the pending call', async () => {
    vi.useFakeTimers()
    const fn = vi.fn()
    const debounced = trailingDebounce(fn, 100)
    debounced()
    debounced.cancel()
    await vi.advanceTimersByTimeAsync(200)
    expect(fn).not.toHaveBeenCalled()
  })
})

describe('createSessionScopedRefresh', () => {
  /** 与 Desktop browser store 的 refresh() 同构：挂起的请求 + 采纳 / 401 处理。 */
  function harness() {
    const scope = createSessionScopedRefresh()
    const state = { browsers: [] as string[], sessionExpiredShown: 0 }
    async function refresh(load: () => Promise<string[]>) {
      const ticket = scope.begin()
      if (ticket === null)
        return
      try {
        const list = await load()
        if (scope.shouldApply(ticket))
          state.browsers = list
      }
      catch {
        if (scope.shouldApply(ticket) && !scope.suppressSessionExpiry())
          state.sessionExpiredShown += 1
      }
    }
    function resetOnLogout() {
      scope.endSession()
      state.browsers = []
    }
    return { scope, state, refresh, resetOnLogout }
  }

  it('a refresh pending across logout does not write the previous user list back', async () => {
    const { state, refresh, resetOnLogout } = harness()
    let respond: (list: string[]) => void = () => {}
    const pending = refresh(() => new Promise(resolve => (respond = resolve)))
    resetOnLogout()
    respond(['previous-user-browser'])
    await pending
    expect(state.browsers).toEqual([])
  })

  it('a refresh that gets 401 while logout is in progress is not reported as session expiry', async () => {
    const { scope, state, refresh, resetOnLogout } = harness()
    let fail: (err: Error) => void = () => {}
    const pending = refresh(() => new Promise((_resolve, reject) => (fail = reject)))
    scope.beginLogout()
    fail(new Error('API 401'))
    await pending
    resetOnLogout()
    expect(state.sessionExpiredShown).toBe(0)
  })

  it('refreshes keep running while instances are being stopped for logout, but not after the session ended', async () => {
    const { scope, state, refresh } = harness()
    scope.beginLogout()
    // 「停止并同步后登出」可能持续数分钟，期间列表仍要反映各实例的同步进度
    await refresh(async () => ['still-visible'])
    expect(state.browsers).toEqual(['still-visible'])
    scope.endSession()
    expect(scope.begin()).toBeNull()
  })

  it('a cancelled logout and a new login both resume normal refreshes', async () => {
    const { scope, state, refresh } = harness()
    scope.beginLogout()
    scope.cancelLogout()
    await refresh(async () => ['a'])
    expect(state.browsers).toEqual(['a'])

    scope.beginLogout()
    scope.endSession()
    scope.beginSession()
    await refresh(async () => { throw new Error('API 401') })
    expect(state.sessionExpiredShown).toBe(1)
  })

  it('still drops out-of-order responses within one session', async () => {
    const { scope } = harness()
    const first = scope.begin()!
    const second = scope.begin()!
    expect(scope.shouldApply(first)).toBe(false)
    expect(scope.shouldApply(second)).toBe(true)
  })
})

describe('shouldSendStopRequest', () => {
  it('a plain stop is not repeated while one is in flight', () => {
    expect(shouldSendStopRequest({ stopInFlight: false, skipInFlight: false })).toBe(true)
    expect(shouldSendStopRequest({ stopInFlight: true, skipInFlight: false })).toBe(false)
  })

  it('skip-sync goes through while a stop with upload is in flight', () => {
    expect(shouldSendStopRequest({ skipSync: true, stopInFlight: true, skipInFlight: false })).toBe(true)
  })

  it('skip-sync is not repeated while a skip request is in flight', () => {
    expect(shouldSendStopRequest({ skipSync: true, stopInFlight: true, skipInFlight: true })).toBe(false)
    expect(shouldSendStopRequest({ skipSync: false, stopInFlight: false, skipInFlight: true })).toBe(false)
  })
})

describe('isLaunchSettled', () => {
  it('only a finished launch settles the takeover retry loop', () => {
    expect(isLaunchSettled({ status: 'launched', instance: {} })).toBe(true)
    expect(isLaunchSettled({ status: 'in_progress' })).toBe(false)
    expect(isLaunchSettled({ status: 'unavailable' })).toBe(false)
  })
})
