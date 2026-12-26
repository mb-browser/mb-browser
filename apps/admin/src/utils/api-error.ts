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