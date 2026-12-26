import { createI18n } from "vue-i18n";
import { emitter } from "@/utils/mitt";
import shellEn from "@/locales/shell/en";
import shellZh from "@/locales/shell/zh";
import mbEn from "@/locales/mbbrowser/en";
import mbZh from "@/locales/mbbrowser/zh";

export const MB_BROWSER_LOCALE_KEY = "mb-browser-locale";
export type MbBrowserLocale = "zh" | "en";

const fallbackLocale: MbBrowserLocale = "zh";

const messages = {
  zh: { ...shellZh, ...mbZh },
  en: { ...shellEn, ...mbEn }
};

function isLocale(value: string | null): value is MbBrowserLocale {
  return value === "zh" || value === "en";
}

/** 浏览器语言 -> 支持的语言：zh* 归到 zh，其余归到 en；无法识别时回退 zh */
function resolveNavigatorLocale(): MbBrowserLocale {
  if (typeof navigator === "undefined") return fallbackLocale;
  const language = navigator.language;
  if (!language) return fallbackLocale;
  return language.toLowerCase().startsWith("zh") ? "zh" : "en";
}

/** 读取当前语言：localStorage 优先，其次浏览器语言，最后回退 zh */
export function getLocale(): MbBrowserLocale {
  if (typeof window === "undefined") return fallbackLocale;
  const stored = window.localStorage.getItem(MB_BROWSER_LOCALE_KEY);
  if (isLocale(stored)) return stored;
  return resolveNavigatorLocale();
}

/** 同步 `<html lang>`，供 CSS/辅助技术识别当前语言 */
export function applyHtmlLang(locale: MbBrowserLocale) {
  if (typeof document === "undefined") return;
  document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
}

/** 切换语言：更新 i18n、localStorage、`<html lang>` 并广播事件 */
export function setLocale(next: MbBrowserLocale) {
  if (typeof window !== "undefined")
    window.localStorage.setItem(MB_BROWSER_LOCALE_KEY, next);
  if (mbbrowserI18n.global.locale.value !== next)
    mbbrowserI18n.global.locale.value = next;
  applyHtmlLang(next);
  emitter.emit("localeChange", next);
}

/** 解析路由标题：优先 titleKey，回退到静态 title */
export function resolveRouteTitle(meta?: {
  titleKey?: string;
  title?: string;
}): string {
  const translate = mbbrowserI18n.global.t as (key: string) => string;
  if (meta?.titleKey) return translate(meta.titleKey);
  return meta?.title ?? "";
}

const initialLocale = getLocale();

export const mbbrowserI18n = createI18n({
  legacy: false,
  locale: initialLocale,
  fallbackLocale,
  messages
});

applyHtmlLang(initialLocale);

/** @deprecated 使用 `getLocale` */
export const getMbBrowserLocale = getLocale;
/** @deprecated 使用 `setLocale` */
export const setMbBrowserLocale = setLocale;