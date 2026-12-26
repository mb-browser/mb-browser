import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { shouldExcludeBrowserSyncPath } from './exclude-paths.js'

export interface BrowserFileEntry {
  hash: string
  size: number
}

export type BrowserManifestMap = Record<string, BrowserFileEntry>

async function hashFile(path: string): Promise<string> {
  const data = await readFile(path)
  return createHash('sha256').update(data).digest('hex')
}

async function walkBrowserFiles(
  browserDir: string,
  onFile: (relativePath: string, absolutePath: string) => Promise<void>,
): Promise<void> {
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const absolutePath = join(dir, entry.name)
      const rel = relative(browserDir, absolutePath).replace(/\\/g, '/')
      if (shouldExcludeBrowserSyncPath(rel))
        continue

      if (entry.isDirectory()) {
        await walk(absolutePath)
        continue
      }
      if (entry.isFile())
        await onFile(rel, absolutePath)
    }
  }

  await walk(browserDir)
}

export async function buildBrowserManifest(browserDir: string): Promise<BrowserManifestMap> {
  const manifest: BrowserManifestMap = {}

  await walkBrowserFiles(browserDir, async (rel, absolutePath) => {
    const info = await stat(absolutePath)
    if (!info.isFile())
      return
    manifest[rel] = {
      hash: await hashFile(absolutePath),
      size: info.size,
    }
  })

  return manifest
}

export interface ManifestDiff {
  added: BrowserManifestMap
  changed: BrowserManifestMap
  deleted: string[]
  uploadBytes: number
}

export function diffManifests(
  previous: BrowserManifestMap | null,
  current: BrowserManifestMap,
): ManifestDiff {
  const added: BrowserManifestMap = {}
  const changed: BrowserManifestMap = {}
  const deleted: string[] = []
  let uploadBytes = 0

  if (!previous) {
    for (const [path, entry] of Object.entries(current)) {
      added[path] = entry
      uploadBytes += entry.size
    }
    return { added, changed, deleted, uploadBytes }
  }

  for (const [path, entry] of Object.entries(current)) {
    const prev = previous[path]
    if (!prev) {
      added[path] = entry
      uploadBytes += entry.size
      continue
    }
    if (prev.hash !== entry.hash) {
      changed[path] = entry
      uploadBytes += entry.size
    }
  }

  for (const path of Object.keys(previous)) {
    if (!(path in current))
      deleted.push(path)
  }

  return { added, changed, deleted, uploadBytes }
}
