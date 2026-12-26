#!/usr/bin/env node
/**
 * electron-vite 开发启动。
 * Linux（含虚拟机）无 root 时 chrome-sandbox 无法 setuid → 自动附加 --no-sandbox。
 */
import { spawn } from 'node:child_process'
import { accessSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const desktopRoot = join(__dirname, '..')

function resolveElectronVite() {
  const candidates = [
    join(desktopRoot, 'node_modules/electron-vite/bin/electron-vite.js'),
    join(desktopRoot, '../../node_modules/electron-vite/bin/electron-vite.js'),
  ]
  for (const path of candidates) {
    try {
      accessSync(path)
      return path
    }
    catch {
      // 尝试下一个
    }
  }
  return null
}

const bin = resolveElectronVite()
const args = ['dev']
if (process.platform === 'linux') {
  args.push('--', '--no-sandbox', '--disable-setuid-sandbox')
  console.log('[desktop:dev] Linux: appending Electron --no-sandbox (no root-owned chrome-sandbox)')
}

const child = bin
  ? spawn(process.execPath, [bin, ...args], { cwd: desktopRoot, stdio: 'inherit', env: process.env })
  : spawn('pnpm', ['exec', 'electron-vite', ...args], {
      cwd: desktopRoot,
      stdio: 'inherit',
      env: process.env,
      shell: process.platform === 'win32',
    })

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 0)
})
