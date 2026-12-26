import type { TrialSettings, TrialSettingsInput } from "@mb-browser/shared";

/**
 * Admin「试用账号」表单：存储量用 MiB 编辑，其余字段与 API 一致。
 * 范围与 apps/api/src/lib/trial.ts 的夹紧区间一致；服务端仍会夹紧，这里只为在保存前给出提示。
 */
export interface TrialSettingsForm {
  maxBrowsers: number;
  maxStorageMiB: number;
  durationDays: number;
  allowPackageExport: boolean;
  allowProxyProfiles: boolean;
  maxPending: number;
  minGithubAccountAgeDays: number;
}

export type TrialNumericField = Exclude<
  keyof TrialSettingsForm,
  "allowPackageExport" | "allowProxyProfiles"
>;

export const MIB = 1024 * 1024;

export const TRIAL_FIELD_LIMITS: Record<
  TrialNumericField,
  { min: number; max: number }
> = {
  maxBrowsers: { min: 0, max: 1000 },
  // API 上限 1 TiB
  maxStorageMiB: { min: 0, max: 1024 * 1024 },
  durationDays: { min: 1, max: 3650 },
  maxPending: { min: 0, max: 100_000 },
  minGithubAccountAgeDays: { min: 0, max: 3650 }
};

export function trialSettingsToForm(
  settings: TrialSettings
): TrialSettingsForm {
  return {
    maxBrowsers: settings.maxBrowsers,
    maxStorageMiB: Math.round(settings.maxStorageBytes / MIB),
    durationDays: settings.durationDays,
    allowPackageExport: settings.allowPackageExport,
    allowProxyProfiles: settings.allowProxyProfiles,
    maxPending: settings.maxPending,
    minGithubAccountAgeDays: settings.minGithubAccountAgeDays
  };
}

/** 第一个越界或非整数的字段；全部合法返回 null。 */
export function findInvalidTrialField(
  form: TrialSettingsForm
): TrialNumericField | null {
  for (const [field, { min, max }] of Object.entries(
    TRIAL_FIELD_LIMITS
  ) as Array<[TrialNumericField, { min: number; max: number }]>) {
    const value = form[field];
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < min ||
      value > max
    )
      return field;
  }
  return null;
}

/**
 * 表单 → PUT 请求体。MiB 换算有舍入：MiB 数未改动时沿用原字节数，避免只是打开保存就改掉了非整 MiB 的值。
 */
export function trialFormToInput(
  form: TrialSettingsForm,
  current: TrialSettings | null
): TrialSettingsInput {
  const unchangedStorage =
    current !== null &&
    Math.round(current.maxStorageBytes / MIB) === form.maxStorageMiB;
  return {
    maxBrowsers: form.maxBrowsers,
    maxStorageBytes: unchangedStorage
      ? current.maxStorageBytes
      : form.maxStorageMiB * MIB,
    durationDays: form.durationDays,
    allowPackageExport: form.allowPackageExport,
    allowProxyProfiles: form.allowProxyProfiles,
    maxPending: form.maxPending,
    minGithubAccountAgeDays: form.minGithubAccountAgeDays
  };
}
