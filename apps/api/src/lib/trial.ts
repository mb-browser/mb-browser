import {
  DEFAULT_TRIAL_DURATION_DAYS,
  DEFAULT_TRIAL_MAX_BROWSERS,
  DEFAULT_TRIAL_MAX_PENDING,
  DEFAULT_TRIAL_MAX_STORAGE_BYTES,
  DEFAULT_TRIAL_MIN_GITHUB_ACCOUNT_AGE_DAYS,
  type TrialSettings,
  type TrialSettingsInput,
} from '@mb-browser/shared'
import { getAppSetting, setAppSetting } from './app-settings.js'

/**
 * ADR-023 §5：试用配额。users.trial_expires_at 非空即试用账号；
 * 配额按 Browser 的 owner 计（ADR-018），共享池（owner 为空）不受约束。
 */

type NumericKey = 'maxBrowsers' | 'maxStorageBytes' | 'durationDays' | 'maxPending' | 'minGithubAccountAgeDays'
type BooleanKey = 'allowPackageExport' | 'allowProxyProfiles'

const NUMERIC_SETTINGS: Record<NumericKey, { key: string, fallback: number, min: number, max: number }> = {
  maxBrowsers: { key: 'trial.max_browsers', fallback: DEFAULT_TRIAL_MAX_BROWSERS, min: 0, max: 1000 },
  maxStorageBytes: { key: 'trial.max_storage_bytes', fallback: DEFAULT_TRIAL_MAX_STORAGE_BYTES, min: 0, max: 1024 ** 4 },
  durationDays: { key: 'trial.duration_days', fallback: DEFAULT_TRIAL_DURATION_DAYS, min: 1, max: 3650 },
  maxPending: { key: 'trial.max_pending', fallback: DEFAULT_TRIAL_MAX_PENDING, min: 0, max: 100_000 },
  minGithubAccountAgeDays: { key: 'trial.min_github_account_age_days', fallback: DEFAULT_TRIAL_MIN_GITHUB_ACCOUNT_AGE_DAYS, min: 0, max: 3650 },
}

const BOOLEAN_SETTINGS: Record<BooleanKey, { key: string, fallback: boolean }> = {
  allowPackageExport: { key: 'trial.allow_package_export', fallback: false },
  allowProxyProfiles: { key: 'trial.allow_proxy_profiles', fallback: false },
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)))
}

export async function getTrialSettings(db: D1Database): Promise<TrialSettings> {
  const { results } = await db
    .prepare(`SELECT key, value FROM app_settings WHERE key LIKE 'trial.%'`)
    .all<{ key: string, value: string }>()
  const stored = new Map((results ?? []).map(row => [row.key, row.value]))
  const settings = {} as TrialSettings
  for (const [name, def] of Object.entries(NUMERIC_SETTINGS) as Array<[NumericKey, typeof NUMERIC_SETTINGS[NumericKey]]>) {
    const raw = stored.get(def.key)
    const parsed = raw === undefined ? Number.NaN : Number(raw)
    settings[name] = Number.isFinite(parsed) ? clampInt(parsed, def.min, def.max) : def.fallback
  }
  for (const [name, def] of Object.entries(BOOLEAN_SETTINGS) as Array<[BooleanKey, typeof BOOLEAN_SETTINGS[BooleanKey]]>) {
    const raw = stored.get(def.key)
    settings[name] = raw === undefined ? def.fallback : raw === 'true'
  }
  return settings
}

export class TrialSettingsValidationError extends Error {
  constructor(readonly field: string) {
    super(`Invalid ${field}`)
    this.name = 'TrialSettingsValidationError'
  }
}

export async function updateTrialSettings(db: D1Database, input: TrialSettingsInput): Promise<TrialSettings> {
  // 先全部校验再写，避免半途失败留下部分修改
  const writes: Array<[string, string]> = []
  for (const [name, def] of Object.entries(NUMERIC_SETTINGS) as Array<[NumericKey, typeof NUMERIC_SETTINGS[NumericKey]]>) {
    const value = input[name]
    if (value === undefined)
      continue
    if (typeof value !== 'number' || !Number.isFinite(value))
      throw new TrialSettingsValidationError(name)
    writes.push([def.key, String(clampInt(value, def.min, def.max))])
  }
  for (const [name, def] of Object.entries(BOOLEAN_SETTINGS) as Array<[BooleanKey, typeof BOOLEAN_SETTINGS[BooleanKey]]>) {
    const value = input[name]
    if (value === undefined)
      continue
    if (typeof value !== 'boolean')
      throw new TrialSettingsValidationError(name)
    writes.push([def.key, String(value)])
  }
  for (const [key, value] of writes)
    await setAppSetting(db, key, value)
  return getTrialSettings(db)
}

/** 单个配置项（按需读，避免每次都扫全部 trial.*）。 */
export async function getTrialBoolean(db: D1Database, name: BooleanKey): Promise<boolean> {
  const raw = await getAppSetting(db, BOOLEAN_SETTINGS[name].key)
  return raw === null ? BOOLEAN_SETTINGS[name].fallback : raw === 'true'
}

export function isTrialUser(row: { trial_expires_at?: string | null }): boolean {
  return row.trial_expires_at != null
}

/** 到期判断不依赖定时任务改状态；无法解析的值按已过期处理（fail-closed）。 */
export function isTrialExpired(row: { trial_expires_at?: string | null }, nowMs: number = Date.now()): boolean {
  if (row.trial_expires_at == null)
    return false
  const expires = Date.parse(row.trial_expires_at)
  return !Number.isFinite(expires) || expires <= nowMs
}

/** 配额 / 能力受限的统一错误；路由映射为 403 + code。 */
export class TrialLimitError extends Error {
  constructor(
    readonly code: 'quota_exceeded' | 'trial_feature_disabled',
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'TrialLimitError'
  }
}

/** 返回 owner 的 trial_expires_at；owner 为空或不是试用账号返回 null。 */
export async function trialOwnerOf(db: D1Database, ownerUserId: string | null): Promise<string | null> {
  if (!ownerUserId)
    return null
  const row = await db
    .prepare('SELECT trial_expires_at FROM users WHERE id = ?')
    .bind(ownerUserId)
    .first<{ trial_expires_at: string | null }>()
  return row?.trial_expires_at ?? null
}

/** 新建 / 克隆 / 转移一个 Browser 给 owner 之前调用：试用账号拥有的数量不得超过上限。 */
export async function assertTrialBrowserQuota(db: D1Database, ownerUserId: string | null): Promise<void> {
  if (!(await trialOwnerOf(db, ownerUserId)))
    return
  const settings = await getTrialSettings(db)
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM browsers WHERE owner_user_id = ?')
    .bind(ownerUserId)
    .first<{ n: number }>()
  const count = row?.n ?? 0
  if (count >= settings.maxBrowsers) {
    throw new TrialLimitError('quota_exceeded', `Trial accounts can own at most ${settings.maxBrowsers} browser(s)`, {
      quota: 'browsers',
      limit: settings.maxBrowsers,
      used: count,
    })
  }
}

/** 试用账号默认禁用的能力（ADR-022 导出包、ADR-021 代理档案）；非试用账号恒允许。 */
export async function assertTrialFeature(
  db: D1Database,
  userId: string,
  feature: 'package_export' | 'proxy_profiles',
): Promise<void> {
  if (!(await trialOwnerOf(db, userId)))
    return
  const allowed = await getTrialBoolean(db, feature === 'package_export' ? 'allowPackageExport' : 'allowProxyProfiles')
  if (!allowed)
    throw new TrialLimitError('trial_feature_disabled', 'This feature is not available to trial accounts', { feature })
}
