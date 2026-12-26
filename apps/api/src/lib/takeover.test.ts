import { describe, expect, it } from 'vitest'
import {
  isTakeoverExpired,
  rowToTakeoverRequest,
  validateTakeoverCreate,
  validateTakeoverDecision,
  validateTakeoverForce,
  TAKEOVER_TTL_MS,
} from './takeover.js'

const NOW = Date.parse('2026-11-21T10:00:00.000Z')

const lock = {
  holderInstanceId: 'instance-a',
  expiresAt: '2026-11-21T10:05:00.000Z',
}

const request = {
  id: 'req-1',
  browserId: 'browser-1',
  fromInstanceId: 'instance-b',
  toInstanceId: 'instance-a',
  status: 'requested' as const,
  createdAt: '2026-11-21T09:59:30.000Z',
  decidedAt: null,
}

describe('validateTakeoverCreate', () => {
  it('accepts a foreign requester against an active lock', () => {
    const result = validateTakeoverCreate({ browserId: 'b1', fromInstanceId: 'instance-b' }, lock, NOW)
    expect(result).toEqual({ ok: true, toInstanceId: 'instance-a' })
  })

  it('rejects missing fields', () => {
    expect(validateTakeoverCreate({}, lock, NOW)).toMatchObject({ ok: false, status: 400 })
    expect(validateTakeoverCreate({ browserId: 'b1' }, lock, NOW)).toMatchObject({ ok: false, status: 400 })
  })

  it('rejects when no active lock exists (start normally instead)', () => {
    expect(validateTakeoverCreate({ browserId: 'b1', fromInstanceId: 'b' }, null, NOW))
      .toMatchObject({ ok: false, status: 400, error: 'No active lock; start normally' })
  })

  it('rejects when lock already expired (start normally instead)', () => {
    const expired = { holderInstanceId: 'instance-a', expiresAt: '2026-11-21T09:00:00.000Z' }
    expect(validateTakeoverCreate({ browserId: 'b1', fromInstanceId: 'b' }, expired, NOW))
      .toMatchObject({ ok: false, status: 400 })
  })

  it('rejects the lock holder requesting takeover of itself', () => {
    expect(validateTakeoverCreate({ browserId: 'b1', fromInstanceId: 'instance-a' }, lock, NOW))
      .toMatchObject({ ok: false, status: 400, error: 'Already holding the lock' })
  })
})

describe('validateTakeoverDecision', () => {
  it('accepts the lock holder deciding a fresh request', () => {
    expect(validateTakeoverDecision(request, 'instance-a', request.createdAt ? Date.parse(request.createdAt) + 1000 : NOW))
      .toEqual({ ok: true })
  })

  it('rejects non-holder decisions', () => {
    expect(validateTakeoverDecision(request, 'instance-c', NOW))
      .toMatchObject({ ok: false, status: 403, error: 'Only the lock holder can decide' })
  })

  it('rejects missing byInstanceId', () => {
    expect(validateTakeoverDecision(request, undefined, NOW)).toMatchObject({ ok: false, status: 400 })
  })

  it('rejects already-decided requests', () => {
    expect(validateTakeoverDecision({ ...request, status: 'approved' }, 'instance-a', NOW))
      .toMatchObject({ ok: false, status: 409, error: 'Request already decided (approved)' })
  })

  it('rejects expired requests', () => {
    expect(validateTakeoverDecision(request, 'instance-a', Date.parse(request.createdAt) + TAKEOVER_TTL_MS + 1))
      .toMatchObject({ ok: false, status: 409, error: 'Request expired' })
  })
})

describe('validateTakeoverForce', () => {
  const base = { request, byInstanceId: 'instance-b', isAdmin: false, holderStale: true, nowMs: NOW }

  it('accepts the requester when the holder is stale', () => {
    expect(validateTakeoverForce(base)).toEqual({ ok: true })
  })

  it('rejects the requester when the holder is online', () => {
    expect(validateTakeoverForce({ ...base, holderStale: false }))
      .toMatchObject({ ok: false, status: 409, error: 'Lock holder is online; ask for approval' })
  })

  it('lets an admin force an online holder', () => {
    expect(validateTakeoverForce({ ...base, isAdmin: true, holderStale: false }))
      .toEqual({ ok: true })
  })

  it('rejects unrelated instances', () => {
    expect(validateTakeoverForce({ ...base, byInstanceId: 'instance-x' }))
      .toMatchObject({ ok: false, status: 403 })
  })

  it('rejects decided or expired requests', () => {
    expect(validateTakeoverForce({
      ...base,
      request: { ...request, status: 'declined' },
    })).toMatchObject({ ok: false, status: 409 })
    expect(validateTakeoverForce({
      ...base,
      nowMs: Date.parse(request.createdAt) + TAKEOVER_TTL_MS + 1,
    })).toMatchObject({ ok: false, status: 409, error: 'Request expired' })
  })

  it('requires byInstanceId', () => {
    expect(validateTakeoverForce({ ...base, byInstanceId: undefined }))
      .toMatchObject({ ok: false, status: 400 })
  })
})

describe('isTakeoverExpired', () => {
  it('is false within TTL and true past it', () => {
    const createdAt = '2026-11-21T10:00:00.000Z'
    expect(isTakeoverExpired(createdAt, Date.parse(createdAt) + TAKEOVER_TTL_MS)).toBe(false)
    expect(isTakeoverExpired(createdAt, Date.parse(createdAt) + TAKEOVER_TTL_MS + 1)).toBe(true)
  })

  it('treats unparseable timestamps as expired', () => {
    expect(isTakeoverExpired('not-a-date', NOW)).toBe(true)
  })
})

describe('rowToTakeoverRequest', () => {
  it('maps snake_case row to camelCase and defaults decidedAt to null', () => {
    expect(rowToTakeoverRequest({
      id: 'r1',
      browser_id: 'b1',
      from_instance_id: 'fb',
      to_instance_id: 'ta',
      status: 'requested',
      created_at: '2026-11-21T10:00:00.000Z',
      decided_at: null,
    })).toEqual({
      id: 'r1',
      browserId: 'b1',
      fromInstanceId: 'fb',
      toInstanceId: 'ta',
      status: 'requested',
      createdAt: '2026-11-21T10:00:00.000Z',
      decidedAt: null,
      forced: false,
    })
  })

  it('maps the forced column when present', () => {
    expect(rowToTakeoverRequest({
      id: 'r2',
      browser_id: 'b1',
      from_instance_id: 'fb',
      to_instance_id: 'ta',
      status: 'approved',
      created_at: '2026-11-21T10:00:00.000Z',
      decided_at: '2026-11-21T10:00:30.000Z',
      forced: 1,
    })).toMatchObject({ forced: true })
  })
})
