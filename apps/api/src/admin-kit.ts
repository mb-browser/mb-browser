/**
 * 运维命令（apps/server 的 `reset-password`、wrangler-kit 的 `cf:reset-password`）用的公共件。
 * 只在 Node 里引用：含 node:readline，Worker 入口不导入本文件。
 */
import { createInterface } from 'node:readline'

export {
  assertResettablePassword,
  findUserByUsernameSql,
  PasswordResetError,
  passwordResetStatements,
  renderSqlScript,
  resetUserPassword,
} from './lib/password-reset.js'
export type { D1Like, D1LikeStatement, PasswordResetResult, PasswordResetTarget, SqlStatement } from './lib/password-reset.js'
export { hashPassword } from './lib/password.js'

/** 非交互时从这个环境变量读新口令（CI / 容器里没有终端）。 */
export const NEW_PASSWORD_ENV = 'MB_NEW_PASSWORD'

function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    const output = rl as unknown as { _writeToOutput?: (text: string) => void }
    rl.question(question, (answer) => {
      rl.close()
      process.stdout.write('\n')
      resolve(answer)
    })
    // question 提示已写出，之后的按键不回显
    output._writeToOutput = () => {}
  })
}

/**
 * 读新口令，不走 argv（避免进 shell 历史与进程列表）。
 * 顺序：环境变量 → 管道 stdin（去掉末尾换行）→ 交互终端不回显输入两次。
 * 不做 trim：首尾空白交给口令规则拒绝，而不是悄悄改掉用户输入的值。
 */
export async function readNewPassword(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const fromEnv = env[NEW_PASSWORD_ENV]
  if (fromEnv)
    return fromEnv
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin)
      chunks.push(Buffer.from(chunk as Buffer))
    return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '')
  }
  const first = await promptHidden('New password (input hidden): ')
  const second = await promptHidden('Repeat new password: ')
  if (first !== second)
    throw new Error('passwords do not match')
  return first
}
