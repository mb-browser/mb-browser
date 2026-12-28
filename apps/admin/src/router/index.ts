// import "@/utils/sso";
import Cookies from "js-cookie";
import { getConfig } from "@/config";
import { emitter } from "@/utils/mitt";
import NProgress from "@/utils/progress";
import { buildHierarchyTree } from "@/utils/tree";
import { resolveRouteTitle } from "@/plugins/mbbrowser-i18n";
import remainingRouter from "./modules/remaining";
import { useMultiTagsStoreHook } from "@/store/modules/multiTags";
import { usePermissionStoreHook } from "@/store/modules/permission";
import {
  isUrl,
  openLink,
  cloneDeep,
  isAllEmpty,
  storageLocal
} from "@pureadmin/utils";
import {
  ascending,
  getTopMenu,
  initRouter,
  getHistoryMode,
  findRouteByPath,
  handleAliveRoute,
  formatTwoStageRoutes,
  formatFlatteningRoutes
} from "./utils";
import { resolveRouteDecision, type RouteDecision } from "./guard";
import {
  type Router,
  type RouteRecordRaw,
  type RouteComponent,
  createRouter
} from "vue-router";
import {
  type DataInfo,
  userKey,
  removeToken,
  multipleTabsKey
} from "@/utils/auth";

/** 自动导入全部静态路由，无需再手动引入！匹配 src/router/modules 目录（任何嵌套级别）中具有 .ts 扩展名的所有文件，除了 remaining.ts 文件
 * 如何匹配所有文件请看：https://github.com/mrmlnc/fast-glob#basic-syntax
 * 如何排除文件请看：https://cn.vitejs.dev/guide/features.html#negative-patterns
 */
const modules: Record<string, any> = import.meta.glob(
  ["./modules/**/*.ts", "!./modules/**/remaining.ts"],
  {
    eager: true
  }
);

/** 原始静态路由（未做任何处理） */
const routes = [];

Object.keys(modules).forEach(key => {
  routes.push(modules[key].default);
});

/** 导出处理后的静态路由（三级及以上的路由全部拍成二级） */
export const constantRoutes: Array<RouteRecordRaw> = formatTwoStageRoutes(
  formatFlatteningRoutes(buildHierarchyTree(ascending(routes.flat(Infinity))))
);

/** 初始的静态路由，用于退出登录时重置路由 */
const initConstantRoutes: Array<RouteRecordRaw> = cloneDeep(constantRoutes);

/** 用于渲染菜单，保持原始层级 */
export const constantMenus: Array<RouteComponent> = ascending(
  routes.flat(Infinity)
).concat(...remainingRouter);

/** 不参与菜单的路由 */
export const remainingPaths = Object.keys(remainingRouter).map(v => {
  return remainingRouter[v].path;
});

/** 创建路由实例 */
export const router: Router = createRouter({
  // .env.* 不入库：新克隆的仓库直接 dev 时没有这个变量，默认 hash（与正式构建一致）
  history: getHistoryMode(import.meta.env.VITE_ROUTER_HISTORY || "hash"),
  routes: constantRoutes.concat(...(remainingRouter as any)),
  strict: true,
  scrollBehavior(to, from, savedPosition) {
    return new Promise(resolve => {
      if (savedPosition) {
        return savedPosition;
      } else {
        if (from.meta.saveSrollTop) {
          const top: number =
            document.documentElement.scrollTop || document.body.scrollTop;
          resolve({ left: 0, top });
        }
      }
    });
  }
});

/** 记录已经加载的页面路径 */
const loadedPaths = new Set<string>();

/** 应用当前路由标题（优先 `meta.titleKey`，回退 `meta.title`） */
function applyRouteTitle(route: {
  matched: Array<{ meta: { title?: string; titleKey?: string } }>;
}) {
  const { matched } = route;
  for (let i = matched.length - 1; i >= 0; i--) {
    const title = resolveRouteTitle(matched[i].meta);
    if (!title) continue;
    const appTitle = getConfig().Title;
    document.title = appTitle ? `${title} | ${appTitle}` : title;
    return;
  }
}

/** 语言切换后立即刷新浏览器标题 */
emitter.on("localeChange", () => {
  applyRouteTitle(router.currentRoute.value);
});

/** 重置已加载页面记录 */
export function resetLoadedPaths() {
  loadedPaths.clear();
}

/** 重置路由 */
export function resetRouter() {
  router.clearRoutes();
  for (const route of initConstantRoutes.concat(...(remainingRouter as any))) {
    router.addRoute(route);
  }
  router.options.routes = formatTwoStageRoutes(
    formatFlatteningRoutes(buildHierarchyTree(ascending(routes.flat(Infinity))))
  );
  usePermissionStoreHook().clearAllCachePage();
  resetLoadedPaths();
}

/** 路由白名单 */
const whiteList = ["/login"];

const { VITE_HIDE_HOME } = import.meta.env;

router.beforeEach((to: ToRouteType, _from, next) => {
  to.meta.loaded = loadedPaths.has(to.path);

  if (!to.meta.loaded) {
    NProgress.start();
  }

  if (to.meta?.keepAlive) {
    handleAliveRoute(to, "add");
    // 页面整体刷新和点击标签页刷新
    if (_from.name === undefined || _from.name === "Redirect") {
      handleAliveRoute(to);
    }
  }
  const userInfo = storageLocal().getItem<DataInfo<number>>(userKey);
  const hasSession = Boolean(Cookies.get(multipleTabsKey)) && Boolean(userInfo);
  const externalLink = isUrl(to?.name as string);
  if (!externalLink) applyRouteTitle(to);

  const decide = (hasLoadedMenus: boolean): RouteDecision =>
    resolveRouteDecision({
      hasSession,
      roles: userInfo?.roles,
      to,
      from: _from,
      whiteList,
      hideHome: VITE_HIDE_HOME === "true",
      hasLoadedMenus,
      externalLink
    });

  const apply = (decision: RouteDecision) => {
    switch (decision.kind) {
      case "stay":
        next(decision.path);
        return;
      case "external":
        openLink(to?.name as string);
        NProgress.done();
        return;
      case "redirect":
        if (decision.clearSession) removeToken();
        next({ path: decision.path });
        return;
      case "bootstrap":
        // 登录后首次进入：先把动态路由挂上，再顺手把当前页塞进标签页
        initRouter().then((router: Router) => {
          if (!useMultiTagsStoreHook().getMultiTagsCache) {
            const { path } = to;
            const route = findRouteByPath(
              path,
              router.options.routes[0].children
            );
            getTopMenu(true);
            // query、params模式路由传参数的标签页不在此处处理
            if (route && (route.meta?.title || route.meta?.titleKey)) {
              if (isAllEmpty(route.parentId) && route.meta?.backstage) {
                // 此处为动态顶级路由（目录）
                const { path, name, meta } = route.children[0];
                useMultiTagsStoreHook().handleTags("push", {
                  path,
                  name,
                  meta
                });
              } else {
                const { path, name, meta } = route;
                useMultiTagsStoreHook().handleTags("push", {
                  path,
                  name,
                  meta
                });
              }
            }
          }
          // 确保动态路由完全加入路由列表并且不影响静态路由（注意：动态路由刷新时router.beforeEach可能会触发两次，第一次触发动态路由还未完全添加，第二次动态路由才完全添加到路由列表，如果需要在router.beforeEach做一些判断可以在to.name存在的条件下去判断，这样就只会触发一次）
          if (isAllEmpty(to.name)) router.push(to.fullPath);
        });
        apply(decide(true));
        return;
      default:
        next();
    }
  };

  apply(decide(usePermissionStoreHook().wholeMenus.length > 0));
});

router.afterEach(to => {
  loadedPaths.add(to.path);
  NProgress.done();
});

export default router;
