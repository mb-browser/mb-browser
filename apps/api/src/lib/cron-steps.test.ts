import { describe, expect, it } from 'vitest'
import { runCronSteps } from './cron-steps.js'

describe('runCronSteps', () => {
  it('a failing step does not stop later steps; failure is reported with name and duration', async () => {
    const ran: string[] = []
    const failures: Array<{ name: string, error: string }> = []
    const results = await runCronSteps([
      { name: 'a', run: async () => { ran.push('a') } },
      { name: 'b', run: async () => { ran.push('b'); throw new Error('boom') } },
      { name: 'c', run: async () => { ran.push('c') } },
    ], {
      now: (() => { let t = 0; return () => (t += 5) })(),
      onFailure: async (r) => { failures.push({ name: r.name, error: r.error ?? '' }) },
    })
    expect(ran).toEqual(['a', 'b', 'c'])
    expect(results.map(r => [r.name, r.ok])).toEqual([['a', true], ['b', false], ['c', true]])
    expect(results.every(r => r.durationMs === 5)).toBe(true)
    expect(failures).toEqual([{ name: 'b', error: 'boom' }])
  })

  it('a throwing onFailure handler does not break the run', async () => {
    const results = await runCronSteps([
      { name: 'x', run: async () => { throw new Error('fail') } },
      { name: 'y', run: async () => {} },
    ], { onFailure: async () => { throw new Error('webhook down') } })
    expect(results.map(r => r.ok)).toEqual([false, true])
  })
})
