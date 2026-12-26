import { describe, expect, it } from 'vitest'
import { buildBrowserListSql, parseBrowserListFilters } from './browser-list.js'

describe('parseBrowserListFilters', () => {
  it('parses group, tag, and ungrouped query params', () => {
    expect(parseBrowserListFilters({
      groupId: ' g1 ',
      tagId: 't1',
      ungrouped: '1',
    })).toEqual({
      groupId: 'g1',
      tagId: 't1',
      ungrouped: true,
    })
  })

  it('returns empty object when no filters', () => {
    expect(parseBrowserListFilters({})).toEqual({})
  })

  it('parses a known scope and ignores unknown ones', () => {
    expect(parseBrowserListFilters({ scope: 'shared' })).toEqual({ scope: 'shared' })
    expect(parseBrowserListFilters({ scope: 'everyone' })).toEqual({})
  })
})

describe('buildBrowserListSql', () => {
  it('builds unfiltered list SQL', () => {
    const { sql, binds } = buildBrowserListSql({})
    expect(sql).toContain('FROM browsers b')
    expect(sql).toContain('LEFT JOIN browser_groups g')
    expect(sql).not.toContain('WHERE')
    expect(binds).toEqual([])
  })

  it('filters by group id', () => {
    const { sql, binds } = buildBrowserListSql({ groupId: 'g1' })
    expect(sql).toContain('b.group_id = ?')
    expect(binds).toEqual(['g1'])
  })

  it('filters ungrouped browsers', () => {
    const { sql } = buildBrowserListSql({ ungrouped: true })
    expect(sql).toContain('b.group_id IS NULL')
  })

  it('joins tag assignments when filtering by tag', () => {
    const { sql, binds } = buildBrowserListSql({ tagId: 'tag-1' })
    expect(sql).toContain('INNER JOIN browser_tag_assignments pta')
    expect(sql).toContain('pta.tag_id = ?')
    expect(binds).toEqual(['tag-1'])
  })

  it('filters a normal user to mine + shared + pool by default', () => {
    const { sql, binds } = buildBrowserListSql({}, { sub: 'u1', role: 'user' })
    expect(sql).toContain('b.owner_user_id = ?')
    expect(sql).toContain('b.owner_user_id IS NULL')
    expect(sql).toContain('browser_shares')
    expect(binds).toEqual(['u1', 'u1'])
  })

  it('filters mine / shared / pool scopes', () => {
    const mine = buildBrowserListSql({ scope: 'mine' }, { sub: 'u1', role: 'user' })
    expect(mine.sql).toContain('b.owner_user_id = ?')
    expect(mine.binds).toEqual(['u1'])

    const shared = buildBrowserListSql({ scope: 'shared' }, { sub: 'u1', role: 'user' })
    expect(shared.sql).toContain('b.owner_user_id != ?')
    expect(shared.binds).toEqual(['u1', 'u1'])

    const pool = buildBrowserListSql({ scope: 'pool' }, { sub: 'u1', role: 'user' })
    expect(pool.sql).toContain('b.owner_user_id IS NULL')
    expect(pool.binds).toEqual([])
  })

  it('does not restrict an admin by default', () => {
    const { sql, binds } = buildBrowserListSql({}, { sub: 'admin', role: 'admin' })
    expect(sql).not.toContain('WHERE')
    expect(binds).toEqual([])
  })

  it('lets an admin request a specific scope', () => {
    const { sql, binds } = buildBrowserListSql({ scope: 'mine' }, { sub: 'admin', role: 'admin' })
    expect(sql).toContain('b.owner_user_id = ?')
    expect(binds).toEqual(['admin'])
  })
})
