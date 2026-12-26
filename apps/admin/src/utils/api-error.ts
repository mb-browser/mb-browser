import { ApiHttpError } from "@mb-browser/core/api";
import { useI18n } from "vue-i18n";

type TranslateFn = (key: string) => string;
type HasMessageFn = (key: string) => boolean;

/**
 * code → HTTP status → 通用文案 的统一解析。
 * 供 ApiHttpError 以及登录页等直接持有 code/status 的场景共用。
 */
export function resolveApiErrorMessage(
  t: TranslateFn,
  te: HasMessageFn,
  code: string | undefined,
  status: number | undefined,
  fallbackKey: string
): string {
  if (code) {
    const codeKey = `mbbrowser.errors.codes.${code}`;
    if (te(codeKey)) return t(codeKey);
  }
  if (status !== undefined) {
    const httpKey = `mbbrowser.errors.http.${status}`;
    if (te(httpKey)) return t(httpKey);
    if (status >= 500) return t("mbbrowser.errors.server");
  }
  return t(fallbackKey);
}

/**
 * axios（`@/utils/http`）抛出的错误：有响应时取 status 与响应体里的 code；
 * 没有响应（断网、超时）返回 `{ network: true }`。不是 axios 错误返回 null。
 */
export function axiosErrorInfo(
  error: unknown
): { status?: number; code?: string; network?: boolean } | null {
  if (!error || typeof error !== "object" || !("isAxiosError" in error))
    return null;
  const response = (
    error as { response?: { status?: number; data?: { code?: unknown } } }
  ).response;
  if (!response) return { network: true };
  const code = response.data?.code;
  return {
    status: response.status,
    code: typeof code === "string" ? code : undefined
  };
}

/**
 * Admin 统一 API 错误文案：
 * - 优先按后端稳定 code 翻译；
 * - 其次按 HTTP status 翻译；
 * - 未知错误用本地化通用文案，英文/原始信息只进控制台或详情。
 */
export function useApiErrorMessage() {
  const { t, te } = useI18n();

  return (error: unknown, fallbackKey = "mbbrowser.errors.generic"): string => {
    if (error instanceof ApiHttpError) {
      return resolveApiErrorMessage(
        t,
        te,
        error.code,
        error.status,
        fallbackKey
      );
    }
    const axiosInfo = axiosErrorInfo(error);
    if (axiosInfo?.network) return t("mbbrowser.errors.network");
    if (axiosInfo)
      return resolveApiErrorMessage(
        t,
        te,
        axiosInfo.code,
        axiosInfo.status,
        fallbackKey
      );
    if (error instanceof TypeError) return t("mbbrowser.errors.network");
    return t(fallbackKey);
  };
}

/** 原始错误仅用于技术详情/日志，不作为主文案。 */
export function apiErrorDetail(error: unknown): string | null {
  if (error instanceof ApiHttpError) return error.rawMessage || error.message;
  if (error instanceof Error) return error.message;
  return null;
}