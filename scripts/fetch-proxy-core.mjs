#!/usr/bin/env node
/**
 * ADR-021 §5：下载并校验 mihomo 代理内核，供 Desktop 打包（vendor/proxy-core）。
 *
 * - 版本与 sha256 固定在本目录 proxy-core.lock.json（来源：GitHub Release asset digest）；
 * - 按平台 / 架构分目录写入 apps/desktop/vendor/proxy-core/<platform>-<arch>/mihomo(.exe)，
 *   `--all` 不再互相覆盖；单目标模式再把该目标「激活」到 vendor/proxy-core/ 根（打包 extraResources、
 *   开发态运行时与其它脚本读取的位置）。`--all` 只激活与本机匹配的目标（若在 lock 中）。
 * - 不执行下载内容；下载失败/校验不符直接退出，不落盘半成品。
 *
 * 用法：
 *   node scripts/fetch-proxy-core.mjs                 # 当前平台
 *   node scripts/fetch-proxy-core.mjs --platform win32 --arch x64
 *   node scripts/fetch-proxy-core.mjs --all            # 三端全量（打包发布准备）
 *   node scripts/fetch-proxy-core.mjs --force          # 覆盖已存在
 */
import { createHash } from 'node:crypto'
import { gunzipSync, inflateRawSync } from 'node:zlib'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const lockPath = join(here, 'proxy-core.lock.json')
const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
const outDir = join(repoRoot, 'apps', 'desktop', 'vendor', 'proxy-core')
const keyDir = key => join(outDir, key)

/** 运行时校验用：把当前 lock 复制到二进制同目录；打包时随 extraResources 进入 resources/proxy-core。 */
function writeLockCopy(dir) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'proxy-core.lock.json'), `${JSON.stringify(lock, null, 2)}\n`)
}

/** 把某个目标的二进制复制到 vendor/proxy-core/ 根（原子替换），并清掉另一种平台的旧二进制。 */
function activate(key) {
  const src = join(keyDir(key), binName(key))
  const dest = join(outDir, binName(key))
  const tmp = `${dest}.tmp-${process.pid}`
  try {
    writeFileSync(tmp, readFileSync(src), { mode: 0o755 })
    if (process.platform !== 'win32')
      chmodSync(tmp, 0o755)
    renameSync(tmp, dest)
  }
  finally {
    rmSync(tmp, { force: true })
  }
  const other = join(outDir, key.startsWith('win32') ? 'mihomo' : 'mihomo.exe')
  rmSync(other, { force: true })
  writeLockCopy(outDir)
  console.log(`[active] ${key}: ${dest}`)
}

function parseArgs(argv) {
  const args = { all: false, force: false, platform: process.platform, arch: process.arch }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--all')
      args.all = true
    else if (arg === '--force')
      args.force = true
    else if (arg === '--platform')
      args.platform = argv[++i]
    else if (arg === '--arch')
      args.arch = argv[++i]
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: node scripts/fetch-proxy-core.mjs [--platform <win32|darwin|linux>] [--arch <x64|arm64>] [--all] [--force]')
      process.exit(0)
    }
    else
      throw new Error(`unknown argument: ${arg}`)
  }
  return args
}

function targetKeys(args) {
  if (args.all)
    return Object.keys(lock.assets)
  const platform = args.platform
  if (!['win32', 'darwin', 'linux'].includes(platform))
    throw new Error(`unsupported platform: ${platform}`)
  const arch = args.arch
  if (!['x64', 'arm64'].includes(arch))
    throw new Error(`unsupported arch: ${arch}`)
  return [`${platform}-${arch}`]
}

const binName = key => (key.startsWith('win32') ? 'mihomo.exe' : 'mihomo')

/** 最小 ZIP 读取：只取单文件 mihomo.exe（release zip 无 zip64/分卷）。 */
function extractFromZip(buf) {
  let eocd = -1
  const min = Math.max(0, buf.length - 65_558)
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x0605_4b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0)
    throw new Error('zip: end of central directory not found')
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x0201_4b50)
      throw new Error('zip: bad central directory entry')
    const method = buf.readUInt16LE(off + 10)
    const compSize = buf.readUInt32LE(off + 20)
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    const localOff = buf.readUInt32LE(off + 42)
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen)
    off += 46 + nameLen + extraLen + commentLen
    if (!/^mihomo[^/]*\.exe$/i.test(name))
      continue
    if (buf.readUInt32LE(localOff) !== 0x0403_4b50)
      throw new Error('zip: bad local file header')
    const localNameLen = buf.readUInt16LE(localOff + 26)
    const localExtraLen = buf.readUInt16LE(localOff + 28)
    const start = localOff + 30 + localNameLen + localExtraLen
    const data = buf.subarray(start, start + compSize)
    if (method === 0)
      return Buffer.from(data)
    if (method === 8)
      return inflateRawSync(data)
    throw new Error(`zip: unsupported compression method ${method}`)
  }
  throw new Error('zip: mihomo.exe not found')
}

function looksLikeExecutable(buf, key) {
  if (buf.length < 1_000_000)
    return false
  if (key.startsWith('win32'))
    return buf[0] === 0x4d && buf[1] === 0x5a // MZ
  if (key.startsWith('linux'))
    return buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46 // ELF
  // darwin: Mach-O 64 小端/大端
  return (buf[0] === 0xcf && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe)
    || (buf[0] === 0xca && buf[1] === 0xfe && buf[2] === 0xba && buf[3] === 0xbe)
}

async function download(key, asset, force) {
  const dir = keyDir(key)
  const dest = join(dir, binName(key))
  if (existsSync(dest) && !force) {
    const binary = readFileSync(dest)
    const binDigest = createHash('sha256').update(binary).digest('hex')
    if (asset.binarySize && binary.length !== asset.binarySize)
      throw new Error(`${key}: existing binary size mismatch (expected ${asset.binarySize}, got ${binary.length})`)
    if (asset.binarySha256 && binDigest !== asset.binarySha256)
      throw new Error(`${key}: existing binary sha256 mismatch (expected ${asset.binarySha256}, got ${binDigest})`)
    writeLockCopy(dir)
    console.log(`[skip] ${key}: ${dest} already exists and matches lock`)
    return
  }
  const url = `https://github.com/MetaCubeX/mihomo/releases/download/${lock.version}/${asset.file}`
  console.log(`[fetch] ${key}: ${asset.file}`)
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok)
    throw new Error(`${key}: download failed HTTP ${res.status}`)
  const archive = Buffer.from(await res.arrayBuffer())
  if (archive.length !== asset.size)
    throw new Error(`${key}: size mismatch (expected ${asset.size}, got ${archive.length})`)
  const digest = createHash('sha256').update(archive).digest('hex')
  if (digest !== asset.sha256)
    throw new Error(`${key}: sha256 mismatch (expected ${asset.sha256}, got ${digest})`)

  const binary = asset.format === 'gz' ? gunzipSync(archive) : extractFromZip(archive)
  if (!looksLikeExecutable(binary, key))
    throw new Error(`${key}: extracted bytes do not look like a ${key} executable`)
  if (asset.binarySize && binary.length !== asset.binarySize)
    throw new Error(`${key}: binary size mismatch (expected ${asset.binarySize}, got ${binary.length})`)
  const binDigest = createHash('sha256').update(binary).digest('hex')
  if (asset.binarySha256 && binDigest !== asset.binarySha256)
    throw new Error(`${key}: binary sha256 mismatch (expected ${asset.binarySha256}, got ${binDigest})`)

  mkdirSync(dir, { recursive: true })
  const tmp = `${dest}.tmp-${process.pid}`
  try {
    writeFileSync(tmp, binary, { mode: 0o755 })
    if (process.platform !== 'win32')
      chmodSync(tmp, 0o755)
    renameSync(tmp, dest)
  }
  finally {
    rmSync(tmp, { force: true })
  }
  writeLockCopy(dir)
  console.log(`[ok] ${key}: ${dest} (${binary.length} bytes, sha256 ${binDigest})`)
}

const args = parseArgs(process.argv.slice(2))
const keys = targetKeys(args)
try {
  for (const key of keys) {
    const asset = lock.assets[key]
    if (!asset)
      throw new Error(`no pinned asset for ${key} (see ${lockPath})`)
    await download(key, asset, args.force)
  }
  const hostKey = `${process.platform}-${process.arch}`
  const activeKey = args.all ? (keys.includes(hostKey) ? hostKey : null) : keys[0]
  if (activeKey)
    activate(activeKey)
  console.log(`\nmihomo ${lock.version} ready in ${outDir}`)
}
catch (err) {
  console.error(`\n[error] ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}