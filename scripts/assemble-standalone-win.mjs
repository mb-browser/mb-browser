#!/usr/bin/env node
/**
 * ADR-022：把导出的加密包 + Windows 壳 + CloakBrowser/mihomo 运行时组装成单个应用目录。
 *
 * 用法：
 *   node scripts/assemble-standalone-win.mjs \
 *     --shell apps/standalone/dist/win-unpacked \
 *     --package <exported-package-dir> \
 *     --chromium <~/.cloakbrowser/chromium-...> \
 *     --mihomo apps/desktop/vendor/proxy-core/mihomo.exe \
 *     --out <output-dir> \
 *     [--zip] [--chromium-version 146.0.7680.177.5] [--mihomo-version v1.19.34]
 */
import { execFileSync } from 'node:child_process'
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'

function parseArgs(argv) {
  const args = new Map()
  const flags = new Set()
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i]
    if (!item.startsWith('--'))
      continue
    const key = item.slice(2)
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) {
      args.set(key, next)
      i += 1
    }
    else {
      flags.add(key)
    }
  }
  return { args, flags }
}

function required(args, key) {
  const value = args.get(key)
  if (!value)
    throw new Error(`missing --${key}`)
  return resolve(value)
}

async function assertDir(path, label) {
  const info = await stat(path).catch(() => null)
  if (!info || !info.isDirectory())
    throw new Error(`${label} is not a directory: ${path}`)
  return path
}

async function assertFile(path, label) {
  const info = await stat(path).catch(() => null)
  if (!info || !info.isFile())
    throw new Error(`${label} is not a file: ${path}`)
  return path
}

const { args, flags } = parseArgs(process.argv.slice(2))
const shell = await assertDir(required(args, 'shell'), '--shell')
const packageDir = await assertDir(required(args, 'package'), '--package')
const output = resolve(args.get('out') ?? 'dist/standalone-package')
const chromium = args.get('chromium') ? await assertDir(resolve(args.get('chromium')), '--chromium') : null
const mihomo = args.get('mihomo') ? await assertFile(resolve(args.get('mihomo')), '--mihomo') : null
const chromiumVersion = args.get('chromium-version')
  ?? (chromium ? basename(chromium).replace(/^chromium-/, '') : null)
const mihomoVersion = args.get('mihomo-version') ?? null

const manifestPath = join(packageDir, 'mb-browser-package.json')
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
if (!manifest || manifest.format !== 1)
  throw new Error('package manifest is missing or unsupported')

// 打包后的壳不下载运行时、也不接受外部内核：缺了就只能在用户机器上报错，所以在组装时拦住
if (!chromium)
  throw new Error('--chromium is required: a packaged standalone shell never downloads CloakBrowser')
// requirements.proxyCore 由导出时的启动配置算出（core 档案或带认证的 SOCKS5）；没有该字段的旧包无法判断，只提示
if (manifest.requirements?.proxyCore === true && !mihomo)
  throw new Error('--mihomo is required: this Browser uses a node proxy profile or an authenticated SOCKS5 proxy')
if (manifest.requirements === undefined && !mihomo)
  console.warn('[assemble] warning: package predates requirements; if the Browser uses a node profile or authenticated SOCKS5, pass --mihomo')

await rm(output, { recursive: true, force: true })
await mkdir(output, { recursive: true })
await cp(shell, output, { recursive: true })

const targetPackage = join(output, 'resources', 'package')
await cp(packageDir, targetPackage, { recursive: true })

if (chromium) {
  const target = join(targetPackage, 'runtime', 'cloakbrowser')
  await mkdir(target, { recursive: true })
  await cp(chromium, target, { recursive: true })
  manifest.runtime.cloakbrowser = {
    platform: 'win32',
    version: chromiumVersion,
    entry: 'runtime/cloakbrowser/chrome.exe',
  }
}

if (mihomo) {
  const target = join(targetPackage, 'runtime', 'proxy-core', 'mihomo.exe')
  await mkdir(join(targetPackage, 'runtime', 'proxy-core'), { recursive: true })
  await cp(mihomo, target)
  manifest.runtime.proxyCore = {
    platform: 'win32',
    version: mihomoVersion,
    entry: 'runtime/proxy-core/mihomo.exe',
  }
}

await writeFile(manifestPath.replace(packageDir, targetPackage), `${JSON.stringify(manifest, null, 2)}\n`)

console.log(`[assemble] app: ${output}`)
console.log(`[assemble] package: ${targetPackage}`)
console.log('[assemble] chromium: bundled')
console.log(`[assemble] mihomo: ${mihomo ? 'bundled' : 'not needed'}`)

if (flags.has('zip')) {
  const zipPath = `${output}.zip`
  await rm(zipPath, { force: true })
  execFileSync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Compress-Archive -Path '${output.replace(/'/g, "''")}\\*' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`,
  ], { stdio: 'inherit' })
  console.log(`[assemble] zip: ${zipPath}`)
}