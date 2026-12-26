/**
 * 路由守卫的判定部分，从 `router/index.ts` 的 `beforeEach` 里抽出来。
 *
 * 抽出来的原因：守卫里最要紧的三条规则（非 admin 的凭据必须被清掉、无权限去 403、
 * 白名单不能困住已登录用户）只有跑起整个 router（`import.meta.glob` 全量静态路由 +
 * 真实 vue-router 实例）才验证得了，实际就等于没人验证。这里只做判定、不碰 next()，
 * 守卫负责按决策执行副作用。
 */

export interface RouteDecisionTarget {
  path: string;
  fullPath: string;
  meta?: { roles?: Array<string> };
}

export interface RouteDecisionFrom {
  fullPath: string;
  name?: string | symbol | null;
}

export interface RouteDecisionInput {
  /** cookie 与 user-info 同时存在才算已登录（与原实现一致） */
  hasSession: boolean;
  /** user-info 里的角色 */
  roles?: Array<string>;
  to: RouteDecisionTarget;
  from: RouteDecisionFrom;
  /** 未登录时可放行的路径 */
  whiteList: ReadonlyArray<string>;
  /** VITE_HIDE_HOME === "true" */
  hideHome: boolean;
  /** 动态菜单是否已加载（刷新后首次进入时为 false） */
  hasLoadedMenus: boolean;
  /** 目标路由的 name 是一个外链 URL */
  externalLink?: boolean;
}

export type RouteDecision =
  | { kind: "allow" }
  /** 停在当前页（已登录却访问了白名单路径） */
  | { kind: "stay"; path: string }
  | { kind: "redirect"; path: string; clearSession: boolean }
  /** 登录后首次进入：先 initRouter 加载动态路由，再按「已加载」重新判定 */
  | { kind: "bootstrap" }
  /** 已登录的 admin 在应用内点了外链：开新窗口，不参与路由跳转 */
  | { kind: "external" };

/**
 * 与 `router/utils.ts` 的 `isOneOfArray` 等价：任一侧不是数组时按放行处理
 * （历史行为，保持不变以免某些没写 meta.roles 的动态路由被误挡）。
 */
function rolesIntersect(required: Array<string> | undefined, roles: Array<string> | undefined) {
  if (!Array.isArray(required) || !Array.isArray(roles)) return true;
  return required.some(role => roles.includes(role));
}

export function resolveRouteDecision(input: RouteDecisionInput): RouteDecision {
  const { hasSession, roles, to, from, whiteList, hideHome, hasLoadedMenus, externalLink } = input;

  const stayOrAllow = (): RouteDecision =>
    whiteList.includes(to.fullPath) ? { kind: "stay", path: from.fullPath } : { kind: "allow" };

  if (!hasSession) {
    if (to.path !== "/login") {
      if (whiteList.includes(to.path)) return { kind: "allow" };
      // 未登录访问受保护页面：顺手清掉可能残留的半截凭据（无 cookie 但有 user-info 的情况）
      return { kind: "redirect", path: "/login", clearSession: true };
    }
    return { kind: "allow" };
  }

  if (!roles?.includes("admin")) {
    // 拿得到 token 但不是管理员：清掉凭据回登录页，不允许带着它继续浏览
    return { kind: "redirect", path: "/login", clearSession: true };
  }

  if (to.meta?.roles && !rolesIntersect(to.meta.roles, roles)) {
    return { kind: "redirect", path: "/error/403", clearSession: false };
  }

  if (hideHome && to.fullPath === "/welcome") {
    return { kind: "redirect", path: "/error/404", clearSession: false };
  }

  // 外链放在 admin / 角色检查之后：非 admin 的凭据必须先被清掉，不能借外链绕过
  if (from.name && externalLink) {
    return { kind: "external" };
  }

  // from.name 为空 = 刷新/首次进入；已加载过菜单就不必再 bootstrap
  if (!from.name && !hasLoadedMenus && to.path !== "/login") {
    return { kind: "bootstrap" };
  }

  return stayOrAllow();
}
