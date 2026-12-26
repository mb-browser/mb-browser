import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { formatSecretsEnvFile, ROTATION_CONSEQUENCES, secretsFilePath } from './secret-plan.js'
import { listWranglerSecrets, putWranglerSecret, whoami, type WranglerResult } from './wrangler.js'
import { readApiWranglerConfig } from './wrangler-config.js'

/** wrangler.jsonc 的 Worker 名；用于本地 secrets 文件名。 */
export function readWorkerName(apiCwd: string): string {
  try {
    // 本地 wrangler.jsonc 被忽略，缺失时回落到跟踪的 example
    const name = readApiWranglerConfig(apiCwd)?.config.name
    return typeof name === 'string' && name ? name : 'worker'
  }
  catch {
    return 'worker'
  }
}

/**
 * 自动生成的值写入仓库外 0600 文件（目录 0700），不打印到 stdout。
 * 用 `wx` 避免覆盖同名旧文件。
 */
export async function writeGeneratedSecretsFile(input: {
  worker: string
  values: Record<string, string>
  header: string
  home?: string
  now?: Date
}): Promise<string> {
  const path = secretsFilePath(input.home ?? homedir(), input.worker, input.now ?? new Date())
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, formatSecretsEnvFile(input.values, input.header), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  return path
}

/**
 * 覆盖不可逆 secret 前的确认：`--yes` 直接通过；交互终端需输入 ROTATE；非交互且无 `--yes` 拒绝。
 */
export async function confirmRotation(names: string[], yes: boolean): Promise<{ ok: boolean, messages: string[] }> {
  if (names.length === 0)
    return { ok: true, messages: [] }
  const messages = names.map(name => `WARNING: rotating ${name}: ${ROTATION_CONSEQUENCES[name] ?? 'existing data encrypted with it becomes unusable.'}`)
  if (yes)
    return { ok: true, messages: [...messages, 'Confirmed by --yes.'] }
  if (!process.stdin.isTTY)
    return { ok: false, messages: [...messages, 'Refusing to rotate in a non-interactive shell without --yes.'] }

  for (const message of messages)
    console.log(message)
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await new Promise<string>(resolve => rl.question(`Type ROTATE to overwrite ${names.join(', ')}: `, resolve))
  rl.close()
  return answer.trim() === 'ROTATE'
    ? { ok: true, messages: [] }
    : { ok: false, messages: ['Rotation cancelled.'] }
}

/**
 * put-secrets / put-license-secrets 的外部副作用（wrangler 调用、确认、落盘）。
 * 抽成依赖是为了让编排顺序可测——测试注入假实现，不会启动 wrangler。
 */
export interface SecretCommandDeps {
  whoami: (cwd: string) => Promise<WranglerResult>
  listSecrets: (cwd: string) => Promise<string[]>
  putSecret: (name: string, value: string, cwd: string) => Promise<void>
  confirmRotation: typeof confirmRotation
  writeGeneratedSecretsFile: typeof writeGeneratedSecretsFile
  readWorkerName: typeof readWorkerName
}

export const defaultSecretCommandDeps: SecretCommandDeps = {
  whoami,
  listSecrets: listWranglerSecrets,
  putSecret: putWranglerSecret,
  confirmRotation,
  writeGeneratedSecretsFile,
  readWorkerName,
}

/**
 * 从环境变量或 stdin 读一个值（不走 argv，避免进 shell 历史与进程参数）。
 * 交互终端时提示输入且不回显；管道输入读到 EOF。
 */
export async function readValueFromEnvOrStdin(name: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const fromEnv = env[name]?.trim()
  if (fromEnv)
    return fromEnv
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin)
      chunks.push(Buffer.from(chunk as Buffer))
    return Buffer.concat(chunks).toString('utf8').trim()
  }
  return new Promise<string>((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    const output = rl as unknown as { _writeToOutput?: (text: string) => void }
    rl.question(`${name} (input hidden, empty to skip): `, (answer) => {
      rl.close()
      process.stdout.write('\n')
      resolve(answer.trim())
    })
    output._writeToOutput = () => {}
  })
}
