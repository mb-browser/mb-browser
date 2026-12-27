import { describe, expect, it } from 'vitest'
import { castForValue, rewritePlaceholders, toPgQuery, translatePgError } from './pg-d1.js'

describe('rewritePlaceholders', () => {
  it('numbers ? and ?N like SQLite and skips strings, quoted identifiers and comments', () => {
    expect(rewritePlaceholders(`SELECT '?', "a?" FROM t -- ?\nWHERE a = ? AND b = ?3 AND c = ? /* ? */`))
      .toBe(`SELECT '?', "a?" FROM t -- ?\nWHERE a = $1 AND b = $3 AND c = $4 /* ? */`)
  })

  it('handles doubled quotes inside string literals', () => {
    expect(rewritePlaceholders(`SELECT 'it''s ?' , ?`)).toBe(`SELECT 'it''s ?' , $1`)
  })

  it('quotes mixed-case aliases and their references, leaving type names and qualified names alone', () => {
    expect(rewritePlaceholders(`SELECT fail_count AS failCount, CAST(? AS TEXT) AS t, 'AS xY' AS s FROM x ORDER BY failCount, t.failCount`))
      .toBe(`SELECT fail_count AS "failCount", CAST($1 AS TEXT) AS t, 'AS xY' AS s FROM x ORDER BY "failCount", t.failCount`)
  })
})

describe('toPgQuery', () => {
  it('annotates parameter types from JS values', () => {
    expect(toPgQuery('SELECT ? + ?, ?, ?, ?', [1, 1.5, 'x', null, true]))
      .toEqual({ sql: 'SELECT $1::bigint + $2::float8, $3, $4, $5::bigint', params: [1, 1.5, 'x', null, 1] })
    expect(castForValue(new Uint8Array(1))).toBe('::bytea')
  })

  it('rejects undefined like D1', () => {
    expect(() => toPgQuery('SELECT ?', [undefined])).toThrow(/D1_TYPE_ERROR/)
  })
})

describe('translatePgError', () => {
  it('maps constraint violations to D1 messages and keeps the cause', () => {
    const pgErr = Object.assign(new Error('duplicate key value violates unique constraint "users_username_key"'), { code: '23505', table: 'users', constraint: 'users_username_key' })
    const err = translatePgError(pgErr) as Error
    expect(err.message).toMatch(/^UNIQUE constraint failed: users\.users_username_key/)
    expect(err.cause).toBe(pgErr)
    const other = new Error('syntax error')
    expect(translatePgError(other)).toBe(other)
  })
})
