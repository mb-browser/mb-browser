import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * 优先用 workspace 内的 wrangler（本机/CI 未必全局安装），否则回退 PATH。
 * 走 node + bin/wrangler.js，避免 Windows 上 .cmd 需要 shell 的问题。
 */
function resolveWranglerCommand(cwd: string): { command: string, prefixArgs: string[] } {
  const js = join(cwd, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
  if (existsSync(js))
    return { command: process.execPath, prefixArgs: [js] }
  return { command: 'wrangler', prefixArgs: [] }
}

export interface WranglerResult {
  stdout: string
  stderr: string
}

/** 账户 ID 不再内置默认值，必须由环境变量提供。 */
export class MissingAccountIdError extends Error {
  constructor() {
    super('CLOUDFLARE_ACCOUNT_ID is not set. Export the Cloudflare account id that owns D1/R2, e.g. `export CLOUDFLARE_ACCOUNT_ID=<32-hex>` (see docs/deployment.md).')
    this.name = 'MissingAccountIdError'
  }
}

export function resolveCloudflareAccountId(): string {
  const value = process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || process.env.CF_ACCOUNT_ID?.trim()
  if (!value)
    throw new MissingAccountIdError()
  return value
}

/**
 * 在指定工作目录运行 wrangler CLI 命令。
 * `accountOverride` 用于验证具体账号的访问权限（默认取环境变量，缺失则抛 MissingAccountIdError）；
 * 传 `null` 表示不绑定账号（`whoami` 这类与账号无关的命令）；
 * `binCwd` 用于从没有本地 wrangler 的目录（如 apps/admin）借解析二进制。
 */
export async function runWrangler(
  args: string[],
  cwd: string,
  accountOverride?: string | null,
  binCwd?: string,
): Promise<WranglerResult> {
  const { command, prefixArgs } = resolveWranglerCommand(binCwd ?? cwd)
  const accountId = accountOverride === null ? null : (accountOverride ?? resolveCloudflareAccountId())
  const { stdout, stderr } = await execFileAsync(command, [...prefixArgs, ...args], {
    cwd,
    env: accountId
      ? { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId, CF_ACCOUNT_ID: accountId }
      : process.env,
    maxBuffer: 10 * 1024 * 1024,
  })
  return { stdout: stdout.trim(), stderr: stderr.trim() }
}

/**
 * 通过 `wrangler whoami` 检查 Cloudflare 登录状态。
 */
export async function whoami(cwd: string): Promise<WranglerResult> {
  return runWrangler(['whoami'], cwd, null)
}

/** 值经 stdin 传给 wrangler，不出现在 argv（进程列表、shell 历史）里。 */
function spawnWranglerWithStdin(args: string[], value: string, cwd: string, binCwd?: string): Promise<void> {
  const accountId = resolveCloudflareAccountId()
  const { command, prefixArgs } = resolveWranglerCommand(binCwd ?? cwd)

  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, [...prefixArgs, ...args], {
      cwd,
      env: {
        ...process.env,
        CLOUDFLARE_ACCOUNT_ID: accountId,
        CF_ACCOUNT_ID: accountId,
      },
      stdio: ['pipe', 'inherit', 'inherit'],
    })

    child.stdin.write(value)
    child.stdin.end()

    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0)
        resolve()
      else
        reject(new Error(`wrangler ${args.join(' ')} exited with code ${code}`))
    })
  })
}

/**
 * 通过 stdin 创建或更新 Worker 密钥（值不会出现在 argv 中）。
 */
export async function putWranglerSecret(
  key: string,
  value: string,
  cwd: string,
): Promise<void> {
  await spawnWranglerWithStdin(['secret', 'put', key], value, cwd)
}

export function pagesSecretPutArgs(key: string, projectName: string): string[] {
  return ['pages', 'secret', 'put', key, '--project-name', projectName]
}

/** 创建或更新 Pages 项目的 secret（同样经 stdin）；下一次部署起生效。 */
export async function putPagesSecret(
  key: string,
  value: string,
  projectName: string,
  cwd: string,
  binCwd?: string,
): Promise<void> {
  await spawnWranglerWithStdin(pagesSecretPutArgs(key, projectName), value, cwd, binCwd)
}

/**
 * 列出 Worker 已有 secret 名称（`wrangler secret list --format json`）。
 * 值永远不会返回，只拿名称用于「已存在则跳过」。
 */
export async function listWranglerSecrets(cwd: string): Promise<string[]> {
  const { stdout } = await runWrangler(['secret', 'list', '--format', 'json'], cwd)
  return parseWranglerSecretList(stdout)
}

export function parseWranglerSecretList(stdout: string): string[] {
  const start = stdout.indexOf('[')
  const end = stdout.lastIndexOf(']')
  if (start < 0 || end < start)
    throw new Error('unexpected `wrangler secret list` output (no JSON array)')
  const parsed = JSON.parse(stdout.slice(start, end + 1)) as unknown
  if (!Array.isArray(parsed))
    throw new Error('unexpected `wrangler secret list` output')
  return parsed
    .map(item => (item && typeof item === 'object' ? (item as { name?: unknown }).name : null))
    .filter((name): name is string => typeof name === 'string')
}
