import type { UpdateBrowserMetadataInput } from '@mb-browser/shared'
import { createCliRuntime, loadCliSettings } from './cli-runtime.js'
import { parseLimitFlag, readJsonFlag } from './flags.js'

const JSON_HINT = 'Provide --json \'{"notes":"…","tagIds":["…"]}\' or --file metadata.json'

async function requireRuntime() {
  const settings = loadCliSettings()
  if (!settings.accessToken)
    throw new Error('Not signed in. Run: mb-browser login <username>')
  return createCliRuntime(settings)
}

export async function runBrowserMetadataGet(browserId: string): Promise<void> {
  const { api } = await requireRuntime()
  const metadata = await api.getBrowserMetadata(browserId)
  console.log(JSON.stringify(metadata, null, 2))
}

export async function runBrowserMetadataSet(browserId: string, argv: string[]): Promise<void> {
  const { api } = await requireRuntime()
  const input: UpdateBrowserMetadataInput = {
    ...readJsonFlag<UpdateBrowserMetadataInput>(argv, JSON_HINT),
    client: 'cli',
  }
  const metadata = await api.updateBrowserMetadata(browserId, input)
  console.log(JSON.stringify(metadata, null, 2))
}

export async function runBrowserMetadataAudit(browserId: string, argv: string[]): Promise<void> {
  const { api } = await requireRuntime()
  const limit = parseLimitFlag(argv)
  const entries = await api.listBrowserMetadataAudit(browserId, limit)
  console.log(JSON.stringify(entries, null, 2))
}

export async function runBrowserTagsList(): Promise<void> {
  const { api } = await requireRuntime()
  const tags = await api.listBrowserTags()
  console.log(JSON.stringify(tags, null, 2))
}

export function printBrowserMetadataHelp(): void {
  console.log('  mb-browser browsers metadata get <browserId>')
  console.log('  mb-browser browsers metadata set <browserId> --json \'{"notes":"…","tagIds":["…"]}\'')
  console.log('  mb-browser browsers metadata set <browserId> --file metadata.json')
  console.log('  mb-browser browsers metadata audit <browserId> [--limit=50]')
}

export function printBrowserTagsHelp(): void {
  console.log('  mb-browser browser-tags list')
}
