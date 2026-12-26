import type { UpdateBrowserConfigInput } from '@mb-browser/shared'
import { createCliRuntime, loadCliSettings } from './cli-runtime.js'
import { parseLimitFlag, readJsonFlag } from './flags.js'

const JSON_HINT = 'Provide --json \'{"geoMode":"manual",...}\' or --file path.json'

async function requireRuntime() {
  const settings = loadCliSettings()
  if (!settings.accessToken)
    throw new Error('Not signed in. Run: mb-browser login <username>')
  return createCliRuntime(settings)
}

export async function runBrowserConfigGet(browserId: string): Promise<void> {
  const { api } = await requireRuntime()
  const config = await api.getBrowserConfig(browserId)
  console.log(JSON.stringify(config, null, 2))
}

export async function runBrowserConfigSet(browserId: string, argv: string[]): Promise<void> {
  const { api } = await requireRuntime()
  const input: UpdateBrowserConfigInput = {
    ...readJsonFlag<UpdateBrowserConfigInput>(argv, JSON_HINT),
    client: 'cli',
  }
  const config = await api.updateBrowserConfig(browserId, input)
  console.log(JSON.stringify(config, null, 2))
}

export async function runBrowserConfigAudit(browserId: string, argv: string[]): Promise<void> {
  const { api } = await requireRuntime()
  const limit = parseLimitFlag(argv)
  const entries = await api.listBrowserConfigAudit(browserId, limit)
  console.log(JSON.stringify(entries, null, 2))
}

export function printBrowserConfigHelp(): void {
  console.log('  mb-browser browsers config get <browserId>')
  console.log('  mb-browser browsers config set <browserId> --json \'{...}\'')
  console.log('  mb-browser browsers config set <browserId> --file config.json')
  console.log('  mb-browser browsers config audit <browserId> [--limit=50]')
}
