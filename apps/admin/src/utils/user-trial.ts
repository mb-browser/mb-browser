import type { UserStatus } from "@mb-browser/shared";

/**
 * 试用账号状态：none = 非试用（trialExpiresAt 为空）。
 * 与服务端 isTrialExpired 一致：到期时刻起即失效，无法解析的值按已到期显示。
 */
export type TrialState = "none" | "active" | "expired";

export function trialState(
  trialExpiresAt: string | null | undefined,
  now: number = Date.now()
): TrialState {
  if (!trialExpiresAt) return "none";
  const ms = Date.parse(trialExpiresAt);
  return !Number.isFinite(ms) || ms <= now ? "expired" : "active";
}

/** 用户列表的状态筛选项；空串 = 全部 */
export const USER_STATUS_FILTERS: ReadonlyArray<UserStatus | ""> = [
  "",
  "pending",
  "active",
  "disabled"
];

export function userStatusTagType(
  status: UserStatus | string
): "success" | "primary" | "warning" {
  if (status === "active") return "success";
  if (status === "pending") return "primary";
  return "warning";
}

/** GitHub 头像地址（列表接口只给 login，不给 avatar_url） */
export function githubAvatarUrl(login: string, size = 40): string {
  return `https://github.com/${encodeURIComponent(login)}.png?size=${size}`;
}

export function githubProfileUrl(login: string): string {
  return `https://github.com/${encodeURIComponent(login)}`;
}
