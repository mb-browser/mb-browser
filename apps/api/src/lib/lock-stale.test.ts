import { describe, expect, it } from 'vitest'
import { isStaleHeartbeat, STALE_HEARTBEAT_MS } from './lock-stale.js'

const NOW = Date.parse('2026-11-21T10:00:00.000Z')

describe('isStaleHeartbeat', () => {
  it('treats a missing heartbeat as stale', () => {
    expect(isStaleHeartbeat(null, 'running', NOW)).toBe(true)
    expect(isStaleHeartbeat(undefined, 'running', NOW)).toBe(true)
  })

  it('accepts a recent heartbeat from a running instance', () => {
    const at = new Date(NOW - 1_000).toISOString()
    expect(isStaleHeartbeat(at, 'running', NOW)).toBe(false)
  })

  it('marks heartbeats older than the threshold as stale', () => {
    const at = new Date(NOW - STALE_HEARTBEAT_MS - 1).toISOString()
    expect(isStaleHeartbeat(at, 'running', NOW)).toBe(true)
  })

  it('treats stopped/error instances as stale even with a fresh heartbeat', () => {
    const at = new Date(NOW - 1_000).toISOString()
    expect(isStaleHeartbeat(at, 'stopped', NOW)).toBe(true)
    expect(isStaleHeartbeat(at, 'error', NOW)).toBe(true)
  })

  it('treats unparseable timestamps as stale', () => {
    expect(isStaleHeartbeat('not-a-date', 'running', NOW)).toBe(true)
  })
})
