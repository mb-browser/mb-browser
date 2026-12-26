import { describe, expect, it } from 'vitest'
import { createSqliteD1, seedUserAndBrowser } from './sqlite-d1.js'

describe('sqlite D1 fixture', () => {
  it('applies migrations and supports RETURNING / changes', async () => {
    const d1 = createSqliteD1()
    seedUserAndBrowser(d1)
    const ins = await d1.prepare(`INSERT INTO sync_locks (browser_id, holder_instance_id, acquired_at, expires_at) VALUES (?, ?, ?, ?) RETURNING holder_instance_id`)
      .bind('b1', 'i1', 'a', 'z').all()
    expect(ins.results).toEqual([{ holder_instance_id: 'i1' }])
    const del = await d1.prepare('DELETE FROM sync_locks WHERE browser_id = ?').bind('b1').run()
    expect(del.meta.changes).toBe(1)
    expect(await d1.prepare('SELECT COUNT(*) AS n FROM sync_locks').first('n')).toBe(0)
  })
})
