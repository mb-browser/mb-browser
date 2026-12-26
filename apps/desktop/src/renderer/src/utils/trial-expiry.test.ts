import { describe, expect, it } from 'vitest'
import { describeTrialExpiry, TRIAL_EXPIRY_WARN_MS } from './trial-expiry'

describe('describeTrialExpiry', () => {
  it('returns null for missing or invalid input', () => {
    expect(describeTrialExpiry(null)).toBeNull()
    expect(describeTrialExpiry(undefined)).toBeNull()
    expect(describeTrialExpiry('not-a-date')).toBeNull()
  })

  it('formats the date in local time', () => {
    const local = new Date(2027, 0, 5, 23, 30)
    expect(describeTrialExpiry(local.toISOString(), local.getTime() - 10 * TRIAL_EXPIRY_WARN_MS)).toEqual({
      date: '2027-01-05',
      soon: false,
    })
  })

  it('flags expiry within two days or already past', () => {
    const now = Date.UTC(2027, 0, 1)
    expect(describeTrialExpiry(new Date(now + TRIAL_EXPIRY_WARN_MS - 1).toISOString(), now)?.soon).toBe(true)
    expect(describeTrialExpiry(new Date(now - 1000).toISOString(), now)?.soon).toBe(true)
    expect(describeTrialExpiry(new Date(now + TRIAL_EXPIRY_WARN_MS + 1000).toISOString(), now)?.soon).toBe(false)
  })
})
