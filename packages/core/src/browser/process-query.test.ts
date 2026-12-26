import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  BROWSER_EXECUTABLE_NAMES_WIN32,
  hasUserDataDirArg,
  listBrowserDirPids,
  posixUserDataDirPattern,
  resolveMainProcessPidForBrowserDir,
  windowsProcessQueryScript,
} from './process-query.js'

describe('process query patterns', () => {
  it('POSIX pattern matches only the exact --user-data-dir argument', () => {
    const re = new RegExp(posixUserDataDirPattern('/home/u/browsers/b1'))
    expect(re.test('/opt/chrome --user-data-dir=/home/u/browsers/b1 --no-first-run')).toBe(true)
    expect(re.test('/opt/chrome --user-data-dir=/home/u/browsers/b1')).toBe(true)
    expect(re.test('mihomo -f /home/u/browsers/b1/.proxy-core/config.json -d /home/u/browsers/b1/.proxy-core')).toBe(false)
    expect(re.test('/opt/chrome --user-data-dir=/home/u/browsers/b10')).toBe(false)
    expect(re.test('/opt/chrome --user-data-dir=/home/u/browsers/b1/Default')).toBe(false)
  })

  it('POSIX pattern escapes regex metacharacters in the path', () => {
    const re = new RegExp(posixUserDataDirPattern('/tmp/a+b (1)/x.y'))
    expect(re.test('chrome --user-data-dir=/tmp/a+b (1)/x.y')).toBe(true)
    expect(re.test('chrome --user-data-dir=/tmp/aab (1)/xzy')).toBe(false)
  })

  it('Windows query filters by executable name and excludes its own PID', () => {
    const script = windowsProcessQueryScript('C:\\Users\\u\\b1', { mainProcessOnly: true })
    expect(script).toContain('$_.ProcessId -ne $PID')
    for (const name of BROWSER_EXECUTABLE_NAMES_WIN32)
      expect(script).toContain(`'${name}'`)
    expect(script).toContain("--type=")
    // 路径中的反斜杠按正则转义，单引号按 PowerShell 规则转义
    expect(script).toContain('C:\\\\Users\\\\u\\\\b1')
    expect(windowsProcessQueryScript("C:\\o'neil", {})).toContain("o''neil")
  })
})

describe('hasUserDataDirArg', () => {
  const cmd = (...args: string[]) => Buffer.from(`${args.join('\0')}\0`)

  it('matches the exact argument by bytes, NUL- or space-separated, including non-ASCII paths', () => {
    const dir = '/home/用户/浏览器/b1'
    expect(hasUserDataDirArg(cmd('/opt/chrome', `--user-data-dir=${dir}`, '--no-first-run'), dir)).toBe(true)
    expect(hasUserDataDirArg(cmd('/opt/chrome', `--user-data-dir=${dir}`), dir)).toBe(true)
    // Chromium 子进程改写过的 argv：空格连接、没有 NUL
    expect(hasUserDataDirArg(Buffer.from(`/opt/chrome --type=renderer --user-data-dir=${dir} --lang=zh`), dir)).toBe(true)
    expect(hasUserDataDirArg(Buffer.from(`/opt/chrome --user-data-dir=${dir}`), dir)).toBe(true)
  })

  it('rejects sibling dirs with the same prefix, sub-paths and the proxy core', () => {
    const dir = '/home/u/browsers/b1'
    expect(hasUserDataDirArg(cmd('/opt/chrome', `--user-data-dir=${dir}0`), dir)).toBe(false)
    expect(hasUserDataDirArg(cmd('/opt/chrome', `--user-data-dir=${dir}/Default`), dir)).toBe(false)
    expect(hasUserDataDirArg(cmd('mihomo', '-f', `${dir}/.proxy-core/config.json`, '-d', `${dir}/.proxy-core`), dir)).toBe(false)
    // 前缀相同的参数在前、精确参数在后：仍能找到
    expect(hasUserDataDirArg(cmd('x', `--user-data-dir=${dir}0`, `--user-data-dir=${dir}`), dir)).toBe(true)
  })
})

describe.skipIf(process.platform === 'win32')('listBrowserDirPids on POSIX', () => {
  let root: string
  const children: ChildProcess[] = []

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'mb-pq-'))
  })

  afterEach(async () => {
    for (const child of children.splice(0))
      child.kill('SIGKILL')
    await rm(root, { recursive: true, force: true })
  })

  function fake(args: string[]): ChildProcess {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', ...args], { stdio: 'ignore' })
    children.push(child)
    return child
  }

  it('finds the browser but not the proxy core or a sibling dir with the same prefix', async () => {
    const browserDir = join(root, 'b1')
    const browser = fake([`--user-data-dir=${browserDir}`])
    fake(['-f', join(browserDir, '.proxy-core', 'config.json'), '-d', join(browserDir, '.proxy-core')])
    fake([`--user-data-dir=${browserDir}0`])
    await new Promise(resolve => setTimeout(resolve, 300))

    const pids = await listBrowserDirPids(browserDir)
    expect(pids).toEqual([browser.pid])
  })

  // C / POSIX locale 下 pgrep -f 匹配不到非 ASCII 路径（systemd、精简环境启动时的默认 locale）
  it.runIf(process.platform === 'linux')('finds a browser whose user-data-dir contains non-ASCII characters under LC_ALL=C', async () => {
    const browserDir = join(root, '浏览器数据', 'b1')
    const browser = fake([`--user-data-dir=${browserDir}`])
    fake([`--user-data-dir=${browserDir}0`])
    await new Promise(resolve => setTimeout(resolve, 300))

    const saved = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG }
    process.env.LC_ALL = 'C'
    process.env.LANG = 'C'
    try {
      expect(await listBrowserDirPids(browserDir)).toEqual([browser.pid])
      expect(await resolveMainProcessPidForBrowserDir(browserDir)).toBe(browser.pid)
    }
    finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined)
          delete process.env[key]
        else
          process.env[key] = value
      }
    }
  })

  it('main-process lookup skips --type= children', async () => {
    const browserDir = join(root, 'b-main')
    fake(['--type=renderer', `--user-data-dir=${browserDir}`])
    const main = fake([`--user-data-dir=${browserDir}`, '--no-first-run'])
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(await resolveMainProcessPidForBrowserDir(browserDir)).toBe(main.pid)
  })
})
