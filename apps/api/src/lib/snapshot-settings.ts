import {
  DEFAULT_SNAPSHOT_MAX_COUNT,
  MAX_SNAPSHOT_MAX_COUNT,
  MIN_SNAPSHOT_MAX_COUNT,
  type SnapshotSettings,
  type SnapshotSettingsInput,
} from '@mb-browser/shared'
import { getAppSetting, setAppSetting } from './app-settings.js'

const SNAPSHOT_MAX_COUNT_KEY = 'snapshot_max_count'

export function clampSnapshotMaxCount(value: number): number {
  if (!Number.isFinite(value))
    return DEFAULT_SNAPSHOT_MAX_COUNT
  return Math.min(MAX_SNAPSHOT_MAX_COUNT, Math.max(MIN_SNAPSHOT_MAX_COUNT, Math.floor(value)))
}

/** 从 app_settings 原始值解析并 clamp 到合法区间。 */
export function resolveSnapshotMaxCount(raw: string | null | undefined): number {
  if (raw == null || raw === '')
    return DEFAULT_SNAPSHOT_MAX_COUNT
  return clampSnapshotMaxCount(Number.parseInt(raw, 10))
}

export async function getSnapshotMaxCount(db: D1Database): Promise<number> {
  const raw = await getAppSetting(db, SNAPSHOT_MAX_COUNT_KEY)
  return resolveSnapshotMaxCount(raw)
}

export async function updateSnapshotMaxCount(db: D1Database, value: number): Promise<number> {
  const next = clampSnapshotMaxCount(value)
  await setAppSetting(db, SNAPSHOT_MAX_COUNT_KEY, String(next))
  return next
}

export async function getSnapshotSettings(db: D1Database): Promise<SnapshotSettings> {
  const snapshotMaxCount = await getSnapshotMaxCount(db)
  return {
    snapshotMaxCount,
    minSnapshotMaxCount: MIN_SNAPSHOT_MAX_COUNT,
    maxSnapshotMaxCount: MAX_SNAPSHOT_MAX_COUNT,
    defaultSnapshotMaxCount: DEFAULT_SNAPSHOT_MAX_COUNT,
  }
}

export async function updateSnapshotSettings(
  db: D1Database,
  input: SnapshotSettingsInput,
): Promise<SnapshotSettings> {
  await updateSnapshotMaxCount(db, input.snapshotMaxCount)
  return getSnapshotSettings(db)
}
