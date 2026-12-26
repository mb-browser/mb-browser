import { describe, expect, it } from 'vitest'
import {
  capabilitiesForAccessRole,
  findActiveUserByUsername,
  getBrowserAccess,
  hasActiveBrowserLock,
  hasCapability,
  requireBrowserAccess,
  resolveBrowserAccessRole,
  type BrowserAccessDescriptor,
} from './browser-access.js'

const user = { sub: 'user-1', username: 'user-1', role: 'user' }
const admin = { sub: 'admin-1', username: 'admin', role: 'admin' }

function fakeDb(handler: (sql: string, binds: unknown[]) => unknown): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind(...binds: unknown[]) {
          return { first: async () => handler(sql, binds) }
        },
      }
    },
  } as unknown as D1Database
}

describe('resolveBrowserAccessRole', () => {
  it('gives admin precedence over ownership', () => {
    expect(resolveBrowserAccessRole({
      actor: admin,
      ownerUserId: 'user-1',
      sharedWithActor: false,
    })).toBe('admin')
  })

  it('resolves owner before share and pool', () => {
    expect(resolveBrowserAccessRole({
      actor: user,
      ownerUserId: 'user-1',
      sharedWithActor: true,
    })).toBe('owner')
  })

  it('resolves shared when another user owns the browser', () => {
    expect(resolveBrowserAccessRole({
      actor: user,
      ownerUserId: 'user-2',
      sharedWithActor: true,
    })).toBe('shared')
  })

  it('resolves pool when owner is null', () => {
    expect(resolveBrowserAccessRole({
      actor: user,
      ownerUserId: null,
      sharedWithActor: false,
    })).toBe('pool')
  })

  it('resolves none for another user’s private browser', () => {
    expect(resolveBrowserAccessRole({
      actor: user,
      ownerUserId: 'user-2',
      sharedWithActor: false,
    })).toBe('none')
  })
})

describe('capabilitiesForAccessRole', () => {
  it('grants full capabilities to admin and owner', () => {
    for (const role of ['admin', 'owner'] as const) {
      expect(capabilitiesForAccessRole(role)).toEqual({
        use: true,
        manage: true,
        share: true,
        delete: true,
        clone: true,
      })
    }
  })

  it('grants only use to shared and pool', () => {
    for (const role of ['shared', 'pool'] as const) {
      expect(capabilitiesForAccessRole(role)).toEqual({
        use: true,
        manage: false,
        share: false,
        delete: false,
        clone: false,
      })
    }
  })

  it('denies everything to none', () => {
    expect(capabilitiesForAccessRole('none')).toEqual({
      use: false,
      manage: false,
      share: false,
      delete: false,
      clone: false,
    })
  })
})

describe('hasCapability', () => {
  const access: BrowserAccessDescriptor = {
    browserId: 'b1',
    ownerUserId: 'user-1',
    ownerUsername: 'alice',
    role: 'owner',
    capabilities: capabilitiesForAccessRole('owner'),
  }

  it('reads the capability map', () => {
    expect(hasCapability(access, 'manage')).toBe(true)
    expect(hasCapability({ ...access, role: 'shared', capabilities: capabilitiesForAccessRole('shared') }, 'manage'))
      .toBe(false)
  })
})

function accessRow(ownerUserId: string | null, shared = 0) {
  return {
    id: 'b1',
    owner_user_id: ownerUserId,
    owner_username: ownerUserId ? 'owner' : null,
    shared_with_actor: shared,
  }
}

describe('getBrowserAccess', () => {
  it('returns owner capabilities for the owner', async () => {
    const db = fakeDb(() => accessRow('user-1'))
    await expect(getBrowserAccess(db, user, 'b1')).resolves.toMatchObject({
      role: 'owner',
      ownerUserId: 'user-1',
      capabilities: { use: true, manage: true, share: true, delete: true, clone: true },
    })
  })

  it('returns shared capabilities for a sharee', async () => {
    const db = fakeDb(() => accessRow('user-2', 1))
    await expect(getBrowserAccess(db, user, 'b1')).resolves.toMatchObject({
      role: 'shared',
      capabilities: { use: true, manage: false, share: false, delete: false, clone: false },
    })
  })

  it('returns pool capabilities for a null owner', async () => {
    const db = fakeDb(() => accessRow(null))
    await expect(getBrowserAccess(db, user, 'b1')).resolves.toMatchObject({
      role: 'pool',
      ownerUserId: null,
      capabilities: { use: true, manage: false, share: false, delete: false, clone: false },
    })
  })

  it('returns admin role regardless of ownership', async () => {
    const db = fakeDb(() => accessRow('user-2'))
    await expect(getBrowserAccess(db, admin, 'b1')).resolves.toMatchObject({ role: 'admin' })
  })

  it('returns null for a missing browser or another user’s private browser', async () => {
    await expect(getBrowserAccess(fakeDb(() => null), user, 'b1')).resolves.toBeNull()
    await expect(getBrowserAccess(fakeDb(() => accessRow('user-2')), user, 'b1')).resolves.toBeNull()
  })
})

describe('requireBrowserAccess', () => {
  it('returns 401 without an actor', async () => {
    await expect(requireBrowserAccess(fakeDb(() => accessRow(null)), undefined, 'b1'))
      .resolves.toMatchObject({ ok: false, status: 401 })
  })

  it('returns 404 when the browser is not visible', async () => {
    const db = fakeDb(() => null)
    await expect(requireBrowserAccess(db, user, 'b1', 'use'))
      .resolves.toMatchObject({ ok: false, status: 404, body: { code: 'browser_not_found' } })
  })

  it('returns 403 for a visible browser without the requested capability', async () => {
    const db = fakeDb(() => accessRow('user-2', 1))
    await expect(requireBrowserAccess(db, user, 'b1', 'manage'))
      .resolves.toMatchObject({ ok: false, status: 403, body: { code: 'forbidden' } })
  })

  it('returns the descriptor when the capability is present', async () => {
    const db = fakeDb(() => accessRow('user-1'))
    await expect(requireBrowserAccess(db, user, 'b1', 'delete'))
      .resolves.toMatchObject({ ok: true, access: { role: 'owner' } })
  })
})

describe('hasActiveBrowserLock', () => {
  it('detects future and expired locks', async () => {
    const future = new Date(Date.now() + 60_000).toISOString()
    const past = new Date(Date.now() - 60_000).toISOString()
    await expect(hasActiveBrowserLock(fakeDb(() => ({ expires_at: future })), 'b1')).resolves.toBe(true)
    await expect(hasActiveBrowserLock(fakeDb(() => ({ expires_at: past })), 'b1')).resolves.toBe(false)
    await expect(hasActiveBrowserLock(fakeDb(() => null), 'b1')).resolves.toBe(false)
  })
})

describe('findActiveUserByUsername', () => {
  it('matches exact active usernames only', async () => {
    const db = fakeDb(() => ({ id: 'u1', username: 'Alice', role: 'user', status: 'active' }))
    await expect(findActiveUserByUsername(db, ' Alice ')).resolves.toEqual({
      id: 'u1',
      username: 'Alice',
      role: 'user',
    })
  })

  it('rejects disabled and missing users', async () => {
    const disabled = fakeDb(() => ({ id: 'u1', username: 'Alice', role: 'user', status: 'disabled' }))
    await expect(findActiveUserByUsername(disabled, 'Alice')).resolves.toBeNull()
    await expect(findActiveUserByUsername(fakeDb(() => null), 'nobody')).resolves.toBeNull()
  })
})
