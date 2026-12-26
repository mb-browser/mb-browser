import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBundleTarGzip, extractBundleTarGzip } from './bundle-tar.js'

let roots: string[] = []

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mb-bundle-tar-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })))
  roots = []
})

// ---------- 手造 ustar（模拟 apps/api tar-gzip.ts 的 materialize 产物：无目录项、prefix 拆分） ----------

/** 按 ustar 约定把路径拆成 prefix(≤155) + name(≤100)，与 API 端 345 偏移处拆分一致。 */
function splitUstarPath(path: string): { prefix: string, name: string } {
  if (path.length <= 100)
    return { prefix: '', name: path }
  // 取最右 '/'：name 段最短、最可能 ≤100；若其 prefix 超 155 再往左收
  let cut = path.lastIndexOf('/')
  while (cut > 155)
    cut = path.lastIndexOf('/', cut - 1)
  if (cut <= 0 || path.length - cut - 1 > 100)
    throw new Error(`path not representable in ustar: ${path}`)
  return { prefix: path.slice(0, cut), name: path.slice(cut + 1) }
}

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, '0') + '\0'
}

/** 生成仅含文件条目的 ustar 归档（无目录项），结尾两个零块。 */
function buildUstarArchive(entries: Array<{ path: string, content: string }>): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    const { prefix, name } = splitUstarPath(entry.path)
    const body = Buffer.from(entry.content, 'utf8')
    const header = Buffer.alloc(512, 0)
    header.write(name, 0, 100, 'utf8')
    header.write(octal(0o644, 8), 100, 'ascii') // mode
    header.write(octal(0, 8), 108, 'ascii') // uid
    header.write(octal(0, 8), 116, 'ascii') // gid
    header.write(octal(body.length, 12), 124, 'ascii') // size
    header.write(octal(Math.floor(Date.now() / 1000), 12), 136, 'ascii') // mtime
    header.write('        ', 148, 8, 'ascii') // chksum 占位
    header.write('0', 156, 1, 'ascii') // typeflag: 普通文件
    header.write('ustar\0', 257, 6, 'utf8') // magic
    header.write('00', 263, 2, 'ascii') // version
    if (prefix)
      header.write(prefix, 345, 155, 'utf8')
    const sum = [...header].reduce((acc, byte) => acc + byte, 0)
    header.write(octal(sum, 7), 148, 'ascii')
    header.write(' ', 155, 1, 'ascii')
    blocks.push(header, body)
    const padding = (512 - (body.length % 512)) % 512
    if (padding > 0)
      blocks.push(Buffer.alloc(padding, 0))
  }
  blocks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(blocks)
}

/** 手造 GNU tar 风格归档：`./` 前缀条目 + 目录项（typeflag '5'）。 */
function buildGnuStyleArchive(): Buffer {
  const makeHeader = (name: string, typeflag: '0' | '5', size: number): Buffer => {
    const header = Buffer.alloc(512, 0)
    header.write(name, 0, 100, 'utf8')
    header.write(octal(typeflag === '5' ? 0o755 : 0o644, 8), 100, 'ascii')
    header.write(octal(0, 8), 108, 'ascii')
    header.write(octal(0, 8), 116, 'ascii')
    header.write(octal(size, 12), 124, 'ascii')
    header.write(octal(Math.floor(Date.now() / 1000), 12), 136, 'ascii')
    header.write('        ', 148, 8, 'ascii')
    header.write(typeflag, 156, 1, 'ascii')
    header.write('ustar  \0', 257, 8, 'utf8') // GNU 风格 magic + version
    const sum = [...header].reduce((acc, byte) => acc + byte, 0)
    header.write(octal(sum, 7), 148, 'ascii')
    header.write(' ', 155, 1, 'ascii')
    return header
  }

  const content = Buffer.from('gnu-style-cookie-data', 'utf8')
  const blocks = [
    makeHeader('./Default', '5', 0),
    makeHeader('./Default/Preferences', '0', content.length),
    content,
  ]
  const padding = (512 - (content.length % 512)) % 512
  if (padding > 0)
    blocks.push(Buffer.alloc(padding, 0))
  blocks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(blocks)
}

// ---------- 用例 ----------

describe('bundle-tar', () => {
  it('round-trip：嵌套目录、空目录、中文/空格文件名、隐藏文件', async () => {
    const root = await makeRoot()
    const src = join(root, 'browser')
    const out = join(root, 'restored')
    await mkdir(join(src, 'Default', 'Sessions'), { recursive: true })
    await mkdir(join(src, 'Default', '数据 目录'), { recursive: true })
    await writeFile(join(src, 'Default', 'Preferences'), '{"e2e_marker":42}')
    await writeFile(join(src, 'Default', '数据 目录', '日志 文件.txt'), '中文内容')
    await writeFile(join(src, 'Default', 'Sessions', '.hidden'), 'x')
    const tarPath = join(root, 'bundle.tar.gz')

    await createBundleTarGzip(src, tarPath)
    await extractBundleTarGzip(tarPath, out)

    expect(await readFile(join(out, 'Default', 'Preferences'), 'utf8')).toBe('{"e2e_marker":42}')
    expect(await readFile(join(out, 'Default', '数据 目录', '日志 文件.txt'), 'utf8')).toBe('中文内容')
    expect(await readFile(join(out, 'Default', 'Sessions', '.hidden'), 'utf8')).toBe('x')
    expect((await readdir(join(out, 'Default', 'Sessions'))).includes('.hidden')).toBe(true)
  })

  it('round-trip：超过 100 字符的路径（ustar prefix 拆分）', async () => {
    const root = await makeRoot()
    const src = join(root, 'browser')
    const out = join(root, 'restored')
    // 全长 70+1+50+1+33 = 155：name 段 84 ≤100，prefix 段 70 ≤155
    const deepRel = ['a'.repeat(70), 'b'.repeat(50), 'c'.repeat(29) + '.txt'].join('/')
    await mkdir(join(src, 'a'.repeat(70), 'b'.repeat(50)), { recursive: true })
    await writeFile(join(src, deepRel), 'deep-payload')
    const tarPath = join(root, 'bundle.tar.gz')

    await createBundleTarGzip(src, tarPath)
    await extractBundleTarGzip(tarPath, out)

    expect(await readFile(join(out, deepRel), 'utf8')).toBe('deep-payload')
  })

  it('兼容 GNU tar 风格产物：./ 前缀 + 目录项', async () => {
    const root = await makeRoot()
    const out = join(root, 'restored')
    const tarPath = join(root, 'legacy.tar.gz')
    await writeFile(tarPath, buildGnuStyleArchive())

    await extractBundleTarGzip(tarPath, out)

    expect(await readFile(join(out, 'Default', 'Preferences'), 'utf8')).toBe('gnu-style-cookie-data')
  })

  it('兼容 API materialize 的 ustar 产物：无目录项 + prefix 拆分', async () => {
    const root = await makeRoot()
    const out = join(root, 'restored')
    const tarPath = join(root, 'materialized.tar.gz')
    const deepRel = ['a'.repeat(70), 'b'.repeat(50), 'obj.bin'].join('/')
    await writeFile(tarPath, buildUstarArchive([{ path: deepRel, content: 'ustar-materialized' }]))

    await extractBundleTarGzip(tarPath, out)

    expect(await readFile(join(out, deepRel), 'utf8')).toBe('ustar-materialized')
  })

  it('解包目标目录不存在时自动创建', async () => {
    const root = await makeRoot()
    const src = join(root, 'browser')
    const out = join(root, 'deep', 'nested', 'restored')
    await mkdir(src, { recursive: true })
    await writeFile(join(src, 'file.txt'), 'ok')
    const tarPath = join(root, 'bundle.tar.gz')

    await createBundleTarGzip(src, tarPath)
    await extractBundleTarGzip(tarPath, out)

    expect(await readFile(join(out, 'file.txt'), 'utf8')).toBe('ok')
  })
})
