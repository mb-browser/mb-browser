#!/usr/bin/env node
/**
 * 供应链检查：本地 mihomo / CloakBrowser 是否与 lock 一致。
 * - mihomo：解包后 binarySha256 / binarySize 必须匹配 scripts/proxy-core.lock.json；
 * - CloakBrowser：包版本、平台浏览器版本，以及安装后关键可执行文件的 sha256/size
 *   必须匹配 scripts/binaries.lock.json。
 *
 * 只读本地文件，不下载、不执行目标。运行时另有 proxy-core-bin.ts 的 fail-closed 校验。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { binaryInfo } from 'cloakbrowser'

const here = dirname(fileURLToPath(import.meta.url))
const desktopRoot = resolve(here, '..')
const repoRoot = resolve(desktopRoot, '..', '..')
const platformKey = `${process.platform}-${process.arch}`
const failures = []
const messages = []

function fail(message) {
  failures.push(message)
}

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  }
  catch (error) {
    throw new Error(`${label} invalid: ${error instanceof Error ? error.message : String(error)}`)
  }
}

// mihomo
try {
  const proxyLock = readJson(join(repoRoot, 'scripts', 'proxy-core.lock.json'), 'proxy-core.lock.json')
  const asset = proxyLock.assets?.[platformKey]
  const binName = process.platform === 'win32' ? 'mihomo.exe' : 'mihomo'
  const binPath = join(desktopRoot, 'vendor', 'proxy-core', binName)
  if (!asset?.binarySha256 || !/^[0-9a-f]{64}$/.test(asset.binarySha256)) {
    fail(`proxy-core.lock.json has no binarySha256 for ${platformKey}`)
  }
  else if (!existsSync(binPath)) {
    fail(`mihomo missing: ${binPath} (run pnpm proxy:core:fetch)`)
  }
  else {
    const bytes = readFileSync(binPath)
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (asset.binarySize && bytes.length !== asset.binarySize)
      fail(`mihomo size mismatch: expected ${asset.binarySize}, got ${bytes.length}`)
    if (digest !== asset.binarySha256)
      fail(`mihomo sha256 mismatch: expected ${asset.binarySha256}, got ${digest}`)
    else
      messages.push(`✓ mihomo ${proxyLock.version ?? ''} ${platformKey}: ${bytes.length} bytes, sha256 ${digest}`)
  }
  if (process.env.MB_PROXY_CORE_BIN?.trim())
    messages.push('! MB_PROXY_CORE_BIN is set; runtime override bypasses sha256 verification')
}
catch (error) {
  fail(`mihomo check failed: ${error instanceof Error ? error.message : String(error)}`)
}

// CloakBrowser
try {
  const binaryLock = readJson(join(repoRoot, 'scripts', 'binaries.lock.json'), 'binaries.lock.json')
  const pkgPath = join(desktopRoot, 'node_modules', 'cloakbrowser', 'package.json')
  const pkg = readJson(pkgPath, 'cloakbrowser package.json')
  if (binaryLock.cloakbrowserPackage && pkg.version !== binaryLock.cloakbrowserPackage)
    fail(`cloakbrowser package mismatch: expected ${binaryLock.cloakbrowserPackage}, got ${pkg.version}`)
  else
    messages.push(`✓ cloakbrowser package ${pkg.version}`)

  // 与 Desktop 启动时一致：按 lock 锁定版本后再查询（见 src/main/binaries-lock.ts）
  const pinned = binaryLock.cloakbrowserBrowser?.[platformKey]?.version
  if (pinned && !process.env.CLOAKBROWSER_VERSION && !process.env.CLOAKBROWSER_BINARY_PATH)
    process.env.CLOAKBROWSER_VERSION = pinned
  const info = binaryInfo()
  if (!info.installed || !info.binaryPath) {
    fail('CloakBrowser binary not installed (launch the desktop app once or update it)')
  }
  else {
    const expected = binaryLock.cloakbrowserBrowser?.[platformKey]
    if (!expected) {
      messages.push(`! CloakBrowser ${platformKey} is not pinned in scripts/binaries.lock.json (installed ${info.version})`)
    }
    else if (info.version !== expected.version) {
      fail(`CloakBrowser browser mismatch: expected ${expected.version}, got ${info.version}`)
    }
    else {
      const root = resolve(info.cacheDir)
      for (const file of expected.files ?? []) {
        const filePath = resolve(root, file.path)
        if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) {
          fail(`CloakBrowser lock path escapes install dir: ${file.path}`)
          continue
        }
        if (!existsSync(filePath)) {
          fail(`CloakBrowser file missing: ${filePath}`)
          continue
        }
        const bytes = readFileSync(filePath)
        const digest = createHash('sha256').update(bytes).digest('hex')
        if (bytes.length !== file.size)
          fail(`CloakBrowser size mismatch (${file.path}): expected ${file.size}, got ${bytes.length}`)
        else if (digest !== file.sha256)
          fail(`CloakBrowser sha256 mismatch (${file.path}): expected ${file.sha256}, got ${digest}`)
        else
          messages.push(`✓ CloakBrowser ${file.path}: ${bytes.length} bytes, sha256 ${digest}`)
      }
      messages.push(`✓ CloakBrowser ${info.version} ${platformKey}`)
    }
  }
}
catch (error) {
  fail(`CloakBrowser check failed: ${error instanceof Error ? error.message : String(error)}`)
}

for (const message of messages)
  console.log(message)
for (const message of failures)
  console.error(`✗ ${message}`)
if (failures.length > 0)
  process.exit(1)
console.log('\nbinaries ok')