import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveWithTimeout } from './async-timeout.js'

describe('resolveWithTimeout', () => {
  afterEach(() => vi.useRealTimers())

  it('returns the value when the promise settles first', async () => {
    await expect(resolveWithTimeout(Promise.resolve(3), 1000, 9)).resolves.toEqual({ value: 3, timedOut: false })
  })

  it('returns the fallback after the timeout and does not wait for the promise', async () => {
    vi.useFakeTimers()
    const never = new Promise<number>(() => {})
    const result = resolveWithTimeout(never, 120_000, 1)
    await vi.advanceTimersByTimeAsync(120_000)
    await expect(result).resolves.toEqual({ value: 1, timedOut: true })
  })

  it('calls onTimeout once when timing out', async () => {
    vi.useFakeTimers()
    const onTimeout = vi.fn()
    const result = resolveWithTimeout(new Promise<number>(() => {}), 10, 0, onTimeout)
    await vi.advanceTimersByTimeAsync(10)
    await result
    expect(onTimeout).toHaveBeenCalledTimes(1)
  })

  it('a rejected promise resolves to the fallback', async () => {
    await expect(resolveWithTimeout(Promise.reject(new Error('x')), 1000, 5)).resolves.toEqual({ value: 5, timedOut: false })
  })
})
