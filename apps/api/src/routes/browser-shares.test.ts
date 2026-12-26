import { beforeEach, describe, expect, it } from 'vitest'
import { createActorRouteHarness, type ActorRouteHarness, type TestActor } from '../test/actor-route-harness.js'
import { browserSharesRouter } from './browser-shares.js'

let h: ActorRouteHarness
let owner: TestActor
let browserId: string

beforeEach(() => {
  h = createActorRouteHarness(app => app.route('/api/browsers', browserSharesRouter))
  owner = h.addUser('owner')
  h.addUser('boss', 'admin')
  h.addUser('gone', 'user', 'disabled')
  h.addUser('peer')
  browserId = h.addBrowser('b1', owner.sub)
})

async function outcome(path: string, username: string) {
  const res = await h.request(owner, 'POST', `/api/browsers/${browserId}/${path}`, { username })
  return { status: res.status, body: await res.json() }
}

describe('share / transfer do not tell an admin apart from a missing user', () => {
  for (const path of ['shares', 'transfer']) {
    it(`${path}: admin, disabled and unknown usernames get the same response`, async () => {
      const unknown = await outcome(path, 'no-such-user')
      expect(unknown.status).toBe(400)
      expect(unknown.body).toMatchObject({ code: 'user_not_found' })
      expect(await outcome(path, 'boss')).toEqual(unknown)
      expect(await outcome(path, 'gone')).toEqual(unknown)
    })
  }

  it('sharing with a regular user still works, and self is still invalid_target', async () => {
    expect((await outcome('shares', 'peer')).status).toBe(200)
    expect((await outcome('shares', 'owner')).body).toMatchObject({ code: 'invalid_target' })
  })

  it('username lookups are throttled per caller', async () => {
    const statuses: number[] = []
    for (let i = 0; i < 35; i++)
      statuses.push((await outcome('shares', `guess-${i}`)).status)
    expect(statuses.slice(0, 30).every(s => s === 400)).toBe(true)
    expect(statuses.slice(30).every(s => s === 429)).toBe(true)
    // 另一个调用方不受影响
    const peer = h.addUser('other-owner')
    const other = h.addBrowser('b2', peer.sub)
    expect((await h.request(peer, 'POST', `/api/browsers/${other}/shares`, { username: 'peer' })).status).toBe(200)
  })
})
