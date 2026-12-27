import { describe, expect, it } from 'vitest'
import { createTestD1 } from '../test/sqlite-d1.js'
import { tryAcquireSyncLock } from './sync-lock-holder.js'
import {
  isSyncLockRevoked,
  LOCK_REVOCATION_RETENTION_MS,
  pruneSyncLockRevocations,
  revokeSyncLock,
} from './sync-lock-revocations.js'

/** 吊销记录与删锁同事务，抢锁语句本身排除被吊销的实例。 */

const B = 'b1'
const NOW = Date.parse('2026-12-26T00:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()

function setup() {
  const db = createTestD1()
  db.raw.prepare(`INSERT INTO browsers (id, name, storage_prefix, created_at, updated_at) VALUES (?, 'b1', 'browsers/b1', '', '')`).run(B)
  const acquire = (instanceId: string, nowMs = NOW) => tryAcquireSyncLock(db, {
    browserId: B,
    instanceId,
    userId: 'u1',
    nowIso: iso(nowMs),
    expiresAt: iso(nowMs + 600_000),
  })
  const lockHolder = () => (db.raw.prepare('SELECT holder_instance_id AS h FROM sync_locks WHERE browser_id = ?').get(B) as { h: string } | undefined)?.h
  return { db, acquire, lockHolder }
}

describe('sync lock revocations', () => {
  it('revokes the current holder atomically and the acquire statement itself refuses that instance', async () => {
    const { db, acquire, lockHolder } = setup()
    expect(await acquire('inst-a')).not.toBeNull()

    expect(await revokeSyncLock(db, { browserId: B, holderInstanceId: 'inst-a', action: 'lock_force_release', nowIso: iso(NOW) })).toBe(true)
    expect(lockHolder()).toBeUndefined()
    expect(await isSyncLockRevoked(db, B, 'inst-a')).toBe(true)

    // 没有任何前置检查：同一条 INSERT 就把被吊销的实例排除掉
    expect(await acquire('inst-a')).toBeNull()
    expect(lockHolder()).toBeUndefined()
    // 其他实例照常可以抢
    expect(await acquire('inst-b')).not.toBeNull()
    expect(await isSyncLockRevoked(db, B, 'inst-b')).toBe(false)
  })

  it('does nothing when the lock already belongs to someone else', async () => {
    const { db, acquire, lockHolder } = setup()
    expect(await acquire('inst-b')).not.toBeNull()

    expect(await revokeSyncLock(db, { browserId: B, holderInstanceId: 'inst-a', action: 'force_takeover', nowIso: iso(NOW) })).toBe(false)
    expect(lockHolder()).toBe('inst-b')
    expect(await isSyncLockRevoked(db, B, 'inst-a')).toBe(false)
    expect(await isSyncLockRevoked(db, B, 'inst-b')).toBe(false)
  })

  it('prunes records older than the retention window', async () => {
    const { db, acquire } = setup()
    await acquire('old')
    await revokeSyncLock(db, { browserId: B, holderInstanceId: 'old', action: 'lock_force_release', nowIso: iso(NOW) })
    await acquire('new', NOW + 1)
    await revokeSyncLock(db, { browserId: B, holderInstanceId: 'new', action: 'lock_force_release', nowIso: iso(NOW + LOCK_REVOCATION_RETENTION_MS) })

    expect(await pruneSyncLockRevocations(db, NOW + LOCK_REVOCATION_RETENTION_MS + 1)).toBe(1)
    expect(await isSyncLockRevoked(db, B, 'old')).toBe(false)
    expect(await isSyncLockRevoked(db, B, 'new')).toBe(true)
  })
})
