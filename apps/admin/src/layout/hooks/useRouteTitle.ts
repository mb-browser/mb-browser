import { useI18n } from "vue-i18n";

type RouteTitleMeta = {
  title?: string;
  titleKey?: string;
};

/**
 * 路由菜单标题解析：优先 `meta.titleKey`，否则回退 `meta.title`。
 * 依赖 `useI18n()` 的响应式 `t`，语言切换后调用方模板会自动重渲染。
 */
export function useRouteTitle() {
  const { t } = useI18n();

  function titleOf(meta?: RouteTitleMeta | null): string {
    if (!meta) return "";
    if (meta.titleKey) return t(meta.titleKey);
    return meta.title ?? "";
  }

  return { titleOf };
}