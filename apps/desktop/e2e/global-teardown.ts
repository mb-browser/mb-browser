import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { E2eRuntimeState } from './helpers/runtime-state.js'

const execFileAsync = promisify(execFile)

async function killPid(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill', ['/F', '/PID', String(pid), '/T']).catch(() => {})
    }
    catch {
      // 已停止
    }
    return
  }

  // POSIX：先 TERM 整个进程组（wrangler/workerd），1s 后仍存活则 KILL。
  // workerd 会忽略 SIGTERM，只发 TERM 会留下监听 8787 的孤儿进程。
  const signalGroup = (signal: NodeJS.Signals): void => {
    try {
      process.kill(-pid, signal)
    }
    catch {
      try {
        process.kill(pid, signal)
      }
      catch {
        // 已停止
      }
    }
  }
  signalGroup('SIGTERM')
  await new Promise(resolve => setTimeout(resolve, 1_000))
  try {
    process.kill(-pid, 0)
    signalGroup('SIGKILL')
  }
  catch {
    // 进程组已退出
  }
}

export default async function globalTeardown(): Promise<void> {
  const statePath = join(fileURLToPath(new URL('.', import.meta.url)), '.runtime.json')
  try {
    const state = JSON.parse(await readFile(statePath, 'utf8')) as E2eRuntimeState
    if (state.startedApi && state.apiPid)
      await killPid(state.apiPid)
  }
  catch {
    // 无运行时状态
  }
}
