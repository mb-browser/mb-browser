import { existsSync } from 'node:fs'
import { PasswordResetError, readNewPassword, resetUserPassword } from '@mb-browser/api/admin-kit'
import { openPgD1 } from '@mb-browser/api/pg-kit'
import type { ServerConfig } from './config.js'
import { createPgPoolExecutor } from './pg-executor.js'
import { openSqliteD1 } from './sqlite-d1.js'

export class ResetPasswordError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ResetPasswordError'
  }
}

/**
 * `mb-server reset-password <username>`：忘记口令时的恢复入口。
 * 新口令从 MB_NEW_PASSWORD / 管道 stdin / 交互终端读，不走 argv。
 * 服务端运行时也可执行（SQLite WAL / PostgreSQL 都允许并发写）；不跑迁移，库必须已由服务端建好。
 */
export async function runResetPasswordCommand(
  config: ServerConfig,
  args: string[],
  out: (line: string) => void,
  readPassword: () => Promise<string> = readNewPassword,
): Promise<void> {
  const username = args[0]?.trim()
  if (!username || args.length > 1)
    throw new ResetPasswordError('usage: reset-password <username>   (new password from MB_NEW_PASSWORD, stdin, or an interactive prompt)')

  if (config.database.driver === 'sqlite' && !existsSync(config.database.path))
    throw new ResetPasswordError(`database not found at ${config.database.path}; start the server once to create it`)

  const password = await readPassword()
  const opened = config.database.driver === 'postgres'
    ? (() => {
        const executor = createPgPoolExecutor(config.database.url, { max: 1 })
        return { db: openPgD1(executor), close: () => executor.end() }
      })()
    : (() => {
        const db = openSqliteD1(config.database.path)
        return { db, close: async () => db.close() }
      })()

  try {
    const user = await resetUserPassword(opened.db, username, password)
    out(`password reset for ${user.username}; all of its sessions were signed out`)
    if (user.status !== 'active')
      out(`note: ${user.username} is ${user.status}; enable it in Admin before signing in`)
  }
  catch (err) {
    if (err instanceof PasswordResetError)
      throw new ResetPasswordError(err.message)
    throw err
  }
  finally {
    await opened.close()
  }
}
