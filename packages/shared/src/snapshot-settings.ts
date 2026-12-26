export const DEFAULT_SNAPSHOT_MAX_COUNT = 20
export const MIN_SNAPSHOT_MAX_COUNT = 5
export const MAX_SNAPSHOT_MAX_COUNT = 100

export interface SnapshotSettings {
  snapshotMaxCount: number
  minSnapshotMaxCount: number
  maxSnapshotMaxCount: number
  defaultSnapshotMaxCount: number
}

export interface SnapshotSettingsInput {
  snapshotMaxCount: number
}
