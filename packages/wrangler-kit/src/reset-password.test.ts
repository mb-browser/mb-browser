import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseD1Results, resetPassword, type ResetPasswordDeps } from './reset-password.js'

const NEW_PASSWORD = 'correct-horse-battery'

function fakeDeps(rows: unknown[], password = NEW_PASSWORD) {
  const calls: string[][] = []
  const scripts: { path: string, content: string }[] = []
  const deps: ResetPasswordDeps = {
    readPassword: async () => password,
    runWrangler: async (args) => {
      calls.push(args)
      const fileArg = args.find(a => a.startsWith('--file='))
      if (fileArg) {
        const path = fileArg.slice('--file='.length)
        scripts.push({ path, content: readFileSync(path, 'utf8') })
        return { stdout: '[{"results":[],"success":true}]', stderr: '' }
      }
      return { stdout: JSON.stringify([{ results: rows, success: true }]), stderr: '' }
    },
  }
  return { deps, calls, scripts }
}

describe('cf reset-password', () => {
  it('looks the user up, then runs the reset script from a temp file that is removed afterwards', async () => {
    const { deps, calls, scripts } = fakeDeps([{ id: 'u-admin', username: 'admin', status: 'active' }])
    const result = await resetPassword('/api', ['admin'], deps)
    expect(result.ok).toBe(true)
    expect(calls).toHaveLength(2)
    expect(calls[0]).toEqual(['d1', 'execute', 'mb-browser-db', '--remote', '--json', '--command', `SELECT id, username, status FROM users WHERE username = 'admin'`])
    expect(calls[1]!.slice(0, 5)).toEqual(['d1', 'execute', 'mb-browser-db', '--remote', '--json'])
    // 口令与哈希都不进 argv
    expect(calls.flat().join(' ')).not.toContain(NEW_PASSWORD)
    expect(scripts[0]!.content).toMatch(/^UPDATE users SET password_hash = '[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+'/)
    expect(scripts[0]!.content).toContain(`DELETE FROM sessions WHERE user_id = 'u-admin';`)
    expect(existsSync(scripts[0]!.path)).toBe(false)
  })

  it('targets the local D1 with --local', async () => {
    const { deps, calls } = fakeDeps([{ id: 'u-admin', username: 'admin', status: 'active' }])
    expect((await resetPassword('/api', ['admin', '--local'], deps)).messages[0]).toContain('local D1')
    expect(calls.every(args => args.includes('--local') && !args.includes('--remote'))).toBe(true)
  })

  it('stops without writing when the user is missing or the password breaks the policy', async () => {
    const missing = fakeDeps([])
    expect(await resetPassword('/api', ['ghost'], missing.deps)).toMatchObject({ ok: false })
    expect(missing.calls).toHaveLength(1)

    const weak = fakeDeps([{ id: 'u-admin', username: 'admin', status: 'active' }], 'short')
    expect(await resetPassword('/api', ['admin'], weak.deps)).toMatchObject({ ok: false })
    expect(weak.calls).toHaveLength(1)
  })

  it('rejects bad arguments and warns about a disabled user', async () => {
    const { deps } = fakeDeps([{ id: 'u-admin', username: 'admin', status: 'disabled' }])
    expect((await resetPassword('/api', [], deps)).ok).toBe(false)
    expect((await resetPassword('/api', ['a', 'b'], deps)).ok).toBe(false)
    expect((await resetPassword('/api', ['admin', '--yes'], deps)).ok).toBe(false)
    const result = await resetPassword('/api', ['admin'], deps)
    expect(result.messages.join('\n')).toContain('admin is disabled')
  })

  it('parses wrangler JSON output even with a preamble', () => {
    expect(parseD1Results<{ id: string }>('some banner\n[{"results":[{"id":"x"}]}]')).toEqual([{ id: 'x' }])
  })
})
