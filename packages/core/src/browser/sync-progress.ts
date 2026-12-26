import type { StartPhase, SyncPhase } from '@mb-browser/shared'

export type SyncProgressCallback = (phase: SyncPhase) => void
export type StartProgressCallback = (phase: StartPhase) => void

export function syncPhaseLabel(phase: SyncPhase): string {
  switch (phase) {
    case 'closing_browser': return 'Closing browser'
    case 'saving_session': return 'Saving session'
    case 'waiting_process': return 'Waiting for browser exit'
    case 'packing_bundle': return 'Packing session bundle'
    case 'uploading_bundle': return 'Uploading to cloud'
    case 'releasing_lock': return 'Releasing sync lock'
    case 'done': return 'Sync complete'
    default: return phase
  }
}

export function startPhaseLabel(phase: StartPhase): string {
  switch (phase) {
    case 'prechecking_session': return 'Checking session'
    case 'acquiring_lock': return 'Acquiring lock'
    case 'pulling_sync': return 'Pulling sync'
    case 'materializing_extensions': return 'Loading extensions'
    case 'preparing_profile': return 'Preparing profile'
    case 'launching_browser': return 'Opening browser'
    case 'restoring_session': return 'Restoring tabs'
    default: return phase
  }
}
