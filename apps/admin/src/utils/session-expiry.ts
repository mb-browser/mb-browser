import { createSessionExpiryGate, isSessionExpiredFailure } from "@mb-browser/shared";
import { mbbrowserI18n } from "@/plugins/mbbrowser-i18n";
import { useUserStoreHook } from "@/store/modules/user";
import { message } from "@/utils/message";

const gate = createSessionExpiryGate();

/** 登录成功后调用：之后的会话失效需要再次处理。 */
export function resetSessionExpiry(): void {
  gate.reset();
}

/**
 * 会话失效的唯一出口——清本地会话并回登录页。
 * 轮询页面的并发 401 只处理一次，避免重复提示与重复跳转。
 */
export function handleSessionExpired(): void {
  if (!gate.trigger()) return;
  const t = mbbrowserI18n.global.t as (key: string) => string;
  message(t("mbbrowser.errors.unauthorized"), { type: "warning" });
  useUserStoreHook().logOut();
}

type FailureLike = {
  name?: string;
  status?: number;
  code?: string;
  response?: { status?: number; data?: { code?: string } };
};

/** axios 错误、ApiHttpError、SessionExpiredError 统一判定；命中则登出。返回是否命中。 */
export function handleIfSessionExpired(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const failure = error as FailureLike;
  const expired = isSessionExpiredFailure({
    name: failure.name,
    status: failure.response?.status ?? failure.status,
    code: failure.response?.data?.code ?? failure.code
  });
  if (expired) handleSessionExpired();
  return expired;
}
