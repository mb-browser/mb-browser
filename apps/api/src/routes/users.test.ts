import { beforeEach, describe, expect, it } from 'vitest'
import { PASSWORD_MIN_LENGTH } from '@mb-browser/shared'
import { verifyPassword } from '../lib/password.js'
import { createActorRouteHarness, type ActorRouteHarness, type TestActor } from '../test/actor-route-harness.js'
import { usersRouter } from './users.js'

let h: ActorRouteHarness
let admin: TestActor

beforeEach(() => {
  h = createActorRouteHarness(app => app.route('/api/admin/users', usersRouter))
  admin = h.addUser('root-admin', 'admin')
})

const code = async (res: Response) => (await res.json() as { code?: string }).code
const userRow = (id: string) => h.d1.raw.prepare('SELECT role, status, password_hash AS hash FROM users WHERE id = ?').get(id) as { role: string, status: string, hash: string }
const GOOD = 'Twelve-Chars-1'

describe('role / status are enums', () => {
  it('the only admin cannot take itself out with an unknown status', async () => {
    const res = await h.request(admin, 'PUT', `/api/admin/users/${admin.sub}`, { status: 'suspended' })
    expect(res.status).toBe(400)
    expect(await code(res)).toBe('invalid_body')
    expect(userRow(admin.sub).status).toBe('active')
  })

  it('update rejects unknown role / status for any user', async () => {
    const bob = h.addUser('bob')
    for (const body of [{ role: 'root' }, { status: 'suspended' }, { role: 1 }, { status: null }, { role: '' }]) {
      const res = await h.request(admin, 'PUT', `/api/admin/users/${bob.sub}`, body)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(await code(res)).toBe('invalid_body')
    }
    expect(userRow(bob.sub)).toMatchObject({ role: 'user', status: 'active' })
  })

  it('create rejects unknown role / status', async () => {
    for (const extra of [{ role: 'root' }, { status: 'whatever' }]) {
      const res = await h.request(admin, 'POST', '/api/admin/users', { username: 'carol', password: GOOD, ...extra })
      expect(res.status, JSON.stringify(extra)).toBe(400)
      expect(await code(res)).toBe('invalid_body')
    }
    expect(h.d1.raw.prepare(`SELECT COUNT(*) AS n FROM users WHERE username = 'carol'`).get()).toEqual({ n: 0 })
  })

  it('non-string username / password / nickname are 400, not 500', async () => {
    for (const body of [{ username: ['a'], password: GOOD }, { username: 'carol', password: { a: 1 } }, { username: 'carol', password: GOOD, nickname: 5 }]) {
      const res = await h.request(admin, 'POST', '/api/admin/users', body)
      expect(res.status, JSON.stringify(body)).toBe(400)
    }
    const bob = h.addUser('bob')
    for (const body of [{ username: 5 }, { password: 123456789012 }, { nickname: {} }])
      expect((await h.request(admin, 'PUT', `/api/admin/users/${bob.sub}`, body)).status, JSON.stringify(body)).toBe(400)
  })

  it('the last-admin guards still work with valid enums', async () => {
    const other = h.addUser('second-admin', 'admin')
    // other 把 admin 降级后成为唯一管理员，不能再禁用 / 降级自己
    expect((await h.request(other, 'PUT', `/api/admin/users/${admin.sub}`, { role: 'user' })).status).toBe(200)
    expect(await code(await h.request(other, 'PUT', `/api/admin/users/${other.sub}`, { status: 'disabled' }))).toBe('cannot_disable_self')
    expect(await code(await h.request(other, 'PUT', `/api/admin/users/${other.sub}`, { role: 'user' }))).toBe('cannot_demote_self')
  })
})

describe('one password rule for create and admin reset', () => {
  it(`create requires at least ${PASSWORD_MIN_LENGTH} characters`, async () => {
    const short = await h.request(admin, 'POST', '/api/admin/users', { username: 'carol', password: 'a' })
    expect(short.status).toBe(400)
    expect(await code(short)).toBe('password_too_short')
    const eleven = await h.request(admin, 'POST', '/api/admin/users', { username: 'carol', password: 'a'.repeat(11) })
    expect(await code(eleven)).toBe('password_too_short')
    expect(await code(await h.request(admin, 'POST', '/api/admin/users', { username: 'carol' }))).toBe('password_required')
    expect((await h.request(admin, 'POST', '/api/admin/users', { username: 'carol', password: GOOD })).status).toBe(201)
  })

  it('create rejects leading / trailing whitespace instead of trimming it', async () => {
    for (const password of [` ${GOOD}`, `${GOOD} `, `${GOOD}\n`]) {
      const res = await h.request(admin, 'POST', '/api/admin/users', { username: 'carol', password })
      expect(res.status).toBe(400)
      expect(await code(res)).toBe('password_whitespace')
    }
  })

  it('the stored hash matches exactly what was submitted', async () => {
    const password = 'inner  space  kept'
    const res = await h.request(admin, 'POST', '/api/admin/users', { username: 'carol', password })
    expect(res.status).toBe(201)
    const { id } = await res.json() as { id: string }
    expect(await verifyPassword(password, userRow(id).hash)).toBe(true)
  })

  it('admin reset applies the same rule and leaves the old password on rejection', async () => {
    const bob = h.addUser('bob')
    for (const [password, expected] of [['short', 'password_too_short'], [`${GOOD} `, 'password_whitespace']] as const) {
      const res = await h.request(admin, 'PUT', `/api/admin/users/${bob.sub}`, { password })
      expect(res.status).toBe(400)
      expect(await code(res)).toBe(expected)
    }
    expect(userRow(bob.sub).hash).toBe('x')
    expect((await h.request(admin, 'PUT', `/api/admin/users/${bob.sub}`, { password: GOOD })).status).toBe(200)
    expect(await verifyPassword(GOOD, userRow(bob.sub).hash)).toBe(true)
  })

  it('an empty password on update means "leave it unchanged"', async () => {
    const bob = h.addUser('bob')
    expect((await h.request(admin, 'PUT', `/api/admin/users/${bob.sub}`, { nickname: 'Bob', password: '' })).status).toBe(200)
    expect(userRow(bob.sub).hash).toBe('x')
  })
})
