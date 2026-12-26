import { captureOAuthCallback } from "@/utils/oauth-flow";

/**
 * 必须是 main.ts 的第一个 import：在 router 创建前把 `?code=&state=` 从地址栏收走。
 * hash 路由（createWebHashHistory("")）会把 pathname + search 当作 base，
 * 不提前清掉的话一次性登录码会一直留在地址栏与浏览历史里。
 */
try {
  const target = captureOAuthCallback({
    storage: window.sessionStorage,
    pathname: window.location.pathname,
    search: window.location.search,
    historyMode: import.meta.env.VITE_ROUTER_HISTORY
  });
  if (target) window.history.replaceState(window.history.state, "", target);
} catch {
  // sessionStorage 不可用（隐私模式等）时按普通启动处理
}
