import { describe, expect, it } from 'vitest'
import {
  listAdminMessages,
  listUserInbox,
  rowToAdminMessage,
  validateAdminMessageInput,
} from './admin-messages.js'

describe('validateAdminMessageInput', () => {
  it('accepts a known kind and trims the body', () => {
    expect(validateAdminMessageInput({ kind: 'delete', body: '  please remove  ' })).toEqual({
      ok: true,
      value: { kind: 'delete', body: 'please remove' },
    })
  })

  it('defaults to other', () => {
    expect(validateAdminMessageInput({ body: 'hello' })).toEqual({
      ok: true,
      value: { kind: 'other', body: 'hello' },
    })
  })

  it('rejects empty and oversized bodies', () => {
    expect(validateAdminMessageInput({ body: '   ' })).toMatchObject({ ok: false })
    expect(validateAdminMessageInput({ body: 'x'.repeat(2001) })).toMatchObject({ ok: false })
  })

  it('rejects unknown kinds', () => {
    expect(validateAdminMessageInput({ kind: 'nope' as never, body: 'x' })).toMatchObject({ ok: false })
  })
})

describe('rowToAdminMessage', () => {
  it('maps nullable snapshot fields', () => {
    expect(rowToAdminMessage({
      id: 'm1',
      browser_id: null,
      browser_name: 'pool-browser',
      from_user_id: null,
      from_username: 'bob',
      kind: 'delete',
      body: 'remove it',
      status: 'open',
      created_at: '2026-11-21T00:00:00.000Z',
      read_at: null,
      read_by_user_id: null,
      resolved_at: null,
      resolved_by_user_id: null,
      reply_body: 'done',
      replied_at: '2026-11-21T01:00:00.000Z',
      replied_by_user_id: 'admin-1',
      user_read_at: null,
    })).toEqual({
      id: 'm1',
      browserId: null,
      browserName: 'pool-browser',
      fromUserId: null,
      fromUsername: 'bob',
      kind: 'delete',
      body: 'remove it',
      status: 'open',
      createdAt: '2026-11-21T00:00:00.000Z',
      readAt: null,
      readByUserId: null,
      resolvedAt: null,
      resolvedByUserId: null,
      replyBody: 'done',
      repliedAt: '2026-11-21T01:00:00.000Z',
      repliedByUserId: 'admin-1',
      userReadAt: null,
    })
  })
})

describe('listAdminMessages', () => {
  it('caps the limit and passes status only when provided', async () => {
    const calls: unknown[][] = []
    const db = {
      prepare(sql: string) {
        expect(sql).toContain('ORDER BY created_at DESC LIMIT ?')
        return {
          bind(...binds: unknown[]) {
            calls.push(binds)
            return { all: async () => ({ results: [] }) }
          },
        }
      },
    } as unknown as D1Database

    await listAdminMessages(db, { limit: 999 })
    await listAdminMessages(db, { status: 'open', limit: 10 })

    expect(calls[0]).toEqual([200])
    expect(calls[1]).toEqual(['open', 10])
  })
})

function inboxRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'm1',
    browser_id: 'b1',
    browser_name: 'Browser One',
    from_user_id: 'u1',
    from_username: 'alice',
    kind: 'edit',
    body: 'please change',
    status: 'resolved',
    created_at: '2026-11-21T10:00:00.000Z',
    read_at: '2026-11-21T10:05:00.000Z',
    read_by_user_id: 'admin',
    resolved_at: '2026-11-21T10:05:00.000Z',
    resolved_by_user_id: 'admin',
    reply_body: 'done',
    replied_at: '2026-11-21T10:05:00.000Z',
    replied_by_user_id: 'admin',
    user_read_at: null,
    ...overrides,
  }
}

function inboxDb(rows: unknown[]): D1Database {
  return {
    prepare() {
      return {
        bind() {
          return { all: async () => ({ results: rows }) }
        },
      }
    },
  } as unknown as D1Database
}

describe('listUserInbox', () => {
  it('marks a reply as unread until the user reads it', async () => {
    const unread = await listUserInbox(inboxDb([inboxRow()]), 'u1')
    expect(unread[0]).toMatchObject({ unread: true, replyBody: 'done' })

    const read = await listUserInbox(inboxDb([inboxRow({
      user_read_at: '2026-11-21T11:00:00.000Z',
    })]), 'u1')
    expect(read[0]?.unread).toBe(false)
  })

  it('does not count threads without a reply as unread', async () => {
    const rows = await listUserInbox(inboxDb([inboxRow({
      reply_body: null,
      replied_at: null,
      replied_by_user_id: null,
    })]), 'u1')
    expect(rows[0]?.unread).toBe(false)
  })
})
