import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertResettablePassword,
  findUserByUsernameSql,
  hashPassword,
  PasswordResetError,
  passwordResetStatements,
  readNewPassword,
  renderSqlScript,
} from '@mb-browser/api/admin-kit'
import { D1_DATABASE_NAME } from './bootstrap.js'
import { runWrangler, type WranglerResult } from './wrangler.js'

/**
 * `pnpm cf:reset-password <username> [--local]`：Cloudflare 形态下忘记口令的恢复入口。
 * 语句与自建的 `mb-server reset-password` 同源（@mb-browser/api/admin-kit），
 * 渲染成临时 SQL 文件（0600，用完即删）交给 `wrangler d1 execute --file`；口令哈希不进 argv。
 */

export interface ResetPasswordDeps {
  runWrangler: (args: string[], cwd: string) => Promise<WranglerResult>
  readPassword: () => Promise<string>
}

export const defaultResetPasswordDeps: ResetPasswordDeps = {
  // 本地 D1 不需要账户 ID
  runWrangler: (args, cwd) => runWrangler(args, cwd, args.includes('--local') ? null : undefined),
  readPassword: () => readNewPassword(),
}

interface D1UserRow {
  id: string
  username: string
  status: string
}

/** `wrangler d1 execute --json` 输出 `[{ results: [...] , success, meta }]`。 */
export function parseD1Results<T>(stdout: string): T[] {
  const start = stdout.indexOf('[')
  if (start < 0)
    throw new Error('unexpected wrangler output (no JSON array)')
  const parsed = JSON.parse(stdout.slice(start)) as Array<{ results?: T[] }>
  return parsed.flatMap(entry => entry.results ?? [])
}

export async function resetPassword(
  apiCwd: string,
  args: string[],
  deps: ResetPasswordDeps = defaultResetPasswordDeps,
): Promise<{ ok: boolean, messages: string[] }> {
  const local = args.includes('--local')
  const positional = args.filter(arg => !arg.startsWith('--'))
  const unknown = args.filter(arg => arg.startsWith('--') && arg !== '--local')
  const username = positional[0]?.trim()
  if (!username || positional.length > 1 || unknown.length > 0)
    return { ok: false, messages: ['usage: pnpm cf:reset-password <username> [--local]   (new password from MB_NEW_PASSWORD, stdin, or an interactive prompt)'] }

  const target = local ? '--local' : '--remote'
  const where = local ? 'local D1' : `remote D1 "${D1_DATABASE_NAME}"`
  const lookup = await deps.runWrangler(['d1', 'execute', D1_DATABASE_NAME, target, '--json', '--command', findUserByUsernameSql(username)], apiCwd)
  const user = parseD1Results<D1UserRow>(lookup.stdout)[0]
  if (!user)
    return { ok: false, messages: [`user not found in ${where}: ${username}`] }

  const password = await deps.readPassword()
  try {
    assertResettablePassword(password)
  }
  catch (err) {
    if (err instanceof PasswordResetError)
      return { ok: false, messages: [err.message] }
    throw err
  }

  const script = renderSqlScript(passwordResetStatements(user, await hashPassword(password), new Date().toISOString()))
  const dir = await mkdtemp(join(tmpdir(), 'mb-reset-'))
  const file = join(dir, 'reset.sql')
  try {
    await writeFile(file, script, { encoding: 'utf8', mode: 0o600 })
    await deps.runWrangler(['d1', 'execute', D1_DATABASE_NAME, target, '--json', `--file=${file}`], apiCwd)
  }
  finally {
    await rm(dir, { recursive: true, force: true })
  }

  const messages = [`Password reset for ${user.username} in ${where}; all of its sessions were signed out.`]
  if (user.status !== 'active')
    messages.push(`Note: ${user.username} is ${user.status}; it cannot sign in until it is enabled.`)
  return { ok: true, messages }
}
