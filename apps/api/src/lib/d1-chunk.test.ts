import { describe, expect, it } from 'vitest'
import { chunkedIn } from './d1-chunk.js'
import { getTagsForBrowsers, validateActiveTagIds } from './browser-tags.js'
import { getGroupNamesForBrowsers } from './browser-groups.js'
import { createSqliteD1, type SqliteD1 } from '../test/sqlite-d1.js'

/** D1 单语句绑定参数上限 100：替身在超限时抛错，复现生产行为。 */
function withBindLimit(d1: SqliteD1, max = 100): D1Database {
  return {
    ...d1,
    prepare(sql: string) {
      const stmt = d1.prepare(sql)
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          if (prop === 'bind') {
            return (...args: unknown[]) => {
              if (args.length > max)
                throw new Error(`D1_ERROR: too many SQL variables (${args.length})`)
              return target.bind(...args)
            }
          }
          return Reflect.get(target, prop, receiver)
        },
      })
    },
  } as unknown as D1Database
}

const ids = Array.from({ length: 250 }, (_, i) => `b${String(i).padStart(3, '0')}`)

function seed(): SqliteD1 {
  const d1 = createSqliteD1()
  d1.raw.prepare(`INSERT INTO browser_groups (id, name, created_at, updated_at) VALUES ('g1', 'G1', '', '')`).run()
  d1.raw.prepare(`INSERT INTO browser_tag_definitions (id, slug, label, color, sort_order, is_active, created_at, updated_at) VALUES ('t1', 'vip', 'VIP', '#fff', 0, 1, '', '')`).run()
  const insert = d1.raw.prepare(`INSERT INTO browsers (id, name, r2_prefix, group_id, created_at, updated_at) VALUES (?, ?, ?, 'g1', '', '')`)
  const tag = d1.raw.prepare(`INSERT INTO browser_tag_assignments (browser_id, tag_id) VALUES (?, 't1')`)
  for (const id of ids) {
    insert.run(id, id, `browsers/${id}`)
    tag.run(id)
  }
  return d1
}

describe('chunkedIn', () => {
  it('splits 250 ids into chunks of at most 90 and merges results', async () => {
    const d1 = seed()
    const sizes: number[] = []
    const rows = await chunkedIn<{ id: string }>(withBindLimit(d1), ids, (placeholders, chunk) => {
      sizes.push(chunk.length)
      return withBindLimit(d1).prepare(`SELECT id FROM browsers WHERE id IN (${placeholders})`).bind(...chunk)
    })
    expect(sizes).toEqual([90, 90, 70])
    expect(rows.map(r => r.id).sort()).toEqual(ids)
  })

  it('empty input runs no statement', async () => {
    let called = false
    expect(await chunkedIn(createSqliteD1(), [], () => { called = true; throw new Error('no') })).toEqual([])
    expect(called).toBe(false)
  })
})

describe('IN-list callers handle 250 ids under the D1 bind limit', () => {
  it('getTagsForBrowsers', async () => {
    const map = await getTagsForBrowsers(withBindLimit(seed()), ids)
    expect(map.size).toBe(250)
    expect([...map.values()].every(tags => tags.length === 1 && tags[0]!.id === 't1')).toBe(true)
  })

  it('getGroupNamesForBrowsers', async () => {
    const map = await getGroupNamesForBrowsers(withBindLimit(seed()), ids)
    expect(map.size).toBe(250)
  })

  it('validateActiveTagIds', async () => {
    const d1 = seed()
    const insert = d1.raw.prepare(`INSERT INTO browser_tag_definitions (id, slug, label, color, sort_order, is_active, created_at, updated_at) VALUES (?, ?, ?, '#fff', 0, 1, '', '')`)
    const tagIds = Array.from({ length: 150 }, (_, i) => `tag${i}`)
    for (const id of tagIds)
      insert.run(id, id, id)
    await expect(validateActiveTagIds(withBindLimit(d1), tagIds)).resolves.toBeUndefined()
    await expect(validateActiveTagIds(withBindLimit(d1), [...tagIds, 'missing'])).rejects.toThrow(/invalid or inactive/)
  })
})
