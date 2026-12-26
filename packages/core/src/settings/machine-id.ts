import { randomUUID } from 'node:crypto'
import type { SettingsStore } from './types.js'

export function resolveMachineId(store: SettingsStore): string {
  const settings = store.get()
  if (settings.machineId)
    return settings.machineId

  const machineId = randomUUID()
  store.update({ machineId })
  return machineId
}
