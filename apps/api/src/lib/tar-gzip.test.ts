import { describe, expect, it } from 'vitest'
import { buildTarGzip, createTarEntry, finalizeTar } from './tar-gzip.js'

describe('tar-gzip', () => {
  it('creates a tar entry with expected size', () => {
    const data = new TextEncoder().encode('hello')
    const entry = createTarEntry('Default/Cookies', data)
    expect(entry.byteLength).toBe(512 + 512)
  })

  it('builds gzip tar archive', async () => {
    const gz = await buildTarGzip([
      { path: 'Default/Preferences', data: new TextEncoder().encode('{}') },
    ])
    expect(gz.byteLength).toBeGreaterThan(10)
    expect(gz[0]).toBe(0x1F)
    expect(gz[1]).toBe(0x8B)
  })

  it('finalizeTar ends with empty blocks', () => {
    const tar = finalizeTar([])
    expect(tar.byteLength).toBe(1024)
  })
})

describe('tar-gzip long / multibyte paths', () => {
  async function roundTrip(files: Array<{ path: string, data: Uint8Array }>): Promise<Map<string, string>> {
    const { gunzipSync } = await import('node:zlib')
    const { Parser } = await import('tar')
    const tarBytes = gunzipSync(await buildTarGzip(files))
    const out = new Map<string, string>()
    await new Promise<void>((resolve, reject) => {
      const parser = new Parser({
        onReadEntry: (entry) => {
          const chunks: Buffer[] = []
          entry.on('data', (c: Buffer) => chunks.push(c))
          entry.on('end', () => out.set(entry.path, Buffer.concat(chunks).toString('utf8')))
        },
      })
      parser.on('end', () => resolve())
      parser.on('error', reject)
      parser.end(tarBytes)
    })
    return out
  }

  it('round-trips a path longer than ustar name+prefix capacity via PAX', async () => {
    const longPath = `Default/${'deep-directory/'.repeat(20)}${'f'.repeat(120)}.json`
    expect(longPath.length).toBeGreaterThan(255)
    const out = await roundTrip([{ path: longPath, data: new TextEncoder().encode('long') }])
    expect(out.get(longPath)).toBe('long')
  })

  it('round-trips a long segment-less path (no slash to split)', async () => {
    const flat = `${'x'.repeat(150)}.txt`
    const out = await roundTrip([{ path: flat, data: new TextEncoder().encode('flat') }])
    expect(out.get(flat)).toBe('flat')
  })

  it('round-trips multibyte paths whose UTF-8 length exceeds 100 bytes', async () => {
    const cjk = `Default/Extensions/${'扩展名称'.repeat(10)}/清单.json`
    expect(cjk.length).toBeLessThan(100)
    expect(new TextEncoder().encode(cjk).byteLength).toBeGreaterThan(100)
    const out = await roundTrip([
      { path: cjk, data: new TextEncoder().encode('中文') },
      { path: 'Default/Preferences', data: new TextEncoder().encode('{}') },
    ])
    expect(out.get(cjk)).toBe('中文')
    expect(out.get('Default/Preferences')).toBe('{}')
  })
})
