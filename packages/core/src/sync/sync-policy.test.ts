import { describe, expect, it } from 'vitest'
import {
  DELTA_BYTES_FULL_THRESHOLD,
  evaluatePullPlan,
  evaluateUploadPlan,
  FORCE_FULL_BEFORE_MATERIALIZE_BYTES,
  MAX_DELTA_COUNT_SINCE_FULL,
  nextPostponeFullDeltasRemaining,
} from './sync-policy.js'

describe('evaluateUploadPlan', () => {
  it('requires full when no baseline', () => {
    expect(evaluateUploadPlan({
      hasLocalBaseline: false,
      isManualSnapshot: false,
      lastFullAtMs: null,
      deltaBytesSinceLastFull: 0,
      deltaCountSinceLastFull: 0,
      postponeFullDeltasRemaining: 0,
    }).mode).toBe('full')
  })

  it('forces full near server materialize limit even with postpone credits', () => {
    const plan = evaluateUploadPlan({
      hasLocalBaseline: true,
      isManualSnapshot: false,
      lastFullAtMs: Date.now(),
      deltaBytesSinceLastFull: FORCE_FULL_BEFORE_MATERIALIZE_BYTES,
      deltaCountSinceLastFull: 0,
      postponeFullDeltasRemaining: 5,
    })
    expect(plan.mode).toBe('full')
    expect(plan.reason).toBe('approach_server_materialize_limit')
  })

  it('prompts full when delta bytes exceed 20MB', () => {
    const plan = evaluateUploadPlan({
      hasLocalBaseline: true,
      isManualSnapshot: false,
      lastFullAtMs: Date.now(),
      deltaBytesSinceLastFull: DELTA_BYTES_FULL_THRESHOLD + 1,
      deltaCountSinceLastFull: 0,
      postponeFullDeltasRemaining: 0,
    })
    expect(plan.mode).toBe('prompt_full')
  })

  it('prompts full when delta count reaches 120', () => {
    const plan = evaluateUploadPlan({
      hasLocalBaseline: true,
      isManualSnapshot: false,
      lastFullAtMs: Date.now(),
      deltaBytesSinceLastFull: 0,
      deltaCountSinceLastFull: MAX_DELTA_COUNT_SINCE_FULL,
      postponeFullDeltasRemaining: 0,
    })
    expect(plan.mode).toBe('prompt_full')
  })

  it('allows delta while postpone credits remain', () => {
    const plan = evaluateUploadPlan({
      hasLocalBaseline: true,
      isManualSnapshot: false,
      lastFullAtMs: Date.now() - 40 * 24 * 60 * 60 * 1000,
      deltaBytesSinceLastFull: DELTA_BYTES_FULL_THRESHOLD + 1,
      deltaCountSinceLastFull: 0,
      postponeFullDeltasRemaining: 3,
    })
    expect(plan.mode).toBe('delta')
  })
})

describe('evaluatePullPlan', () => {
  it('prefers incremental when within limits', () => {
    expect(evaluatePullPlan({
      hasLocalBaseline: true,
      hasCompleteVersionChain: true,
      pendingPullBytes: 1024,
      deltaChainDepth: 5,
    }).mode).toBe('delta')
  })

  it('falls back to full when pull exceeds 20MB', () => {
    expect(evaluatePullPlan({
      hasLocalBaseline: true,
      hasCompleteVersionChain: true,
      pendingPullBytes: DELTA_BYTES_FULL_THRESHOLD + 1,
      deltaChainDepth: 2,
    }).mode).toBe('full')
  })
})

describe('nextPostponeFullDeltasRemaining', () => {
  it('decrements existing credits', () => {
    expect(nextPostponeFullDeltasRemaining(3)).toBe(2)
  })
})
