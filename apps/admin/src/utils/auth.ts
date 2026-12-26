import Cookies from "js-cookie";
import { useUserStoreHook } from "@/store/modules/user";
import { storageLocal, isString, isIncludeAllChildren } from "@pureadmin/utils";
import { resolveExpiresMs } from "./token-session";

export interface DataInfo<T> {
  /** token */
  accessToken: string;
  /** `accessToken`的过期时间（时间戳） */
  expires: T;
  /** API 返回的毫秒时间戳 —— 过期检查优先使用。 */
  expiresAt?: number;
  /** 用于调用刷新accessToken的接口时所需的token */
  refreshToken: string;
  /** 头像 */
  avatar?: string;
  /** 用户名 */
  username?: string;
  /** 昵称 */
  nickname?: string;
  /** 当前登录用户的角色 */
  roles?: Array<string>;
  /** 当前登录用户的按钮级别权限 */
  permissions?: Array<string>;
}

export const userKey = "user-info";
export const TokenKey = "authorized-token";
/**
 * 通过`multiple-tabs`是否在`cookie`中，判断用户是否已经登录系统，
 * 从而支持多标签页打开已经登录的系统后无需再登录。
 * 浏览器完全关闭后`multiple-tabs`将自动从`cookie`中销毁，
 * 再次打开浏览器需要重新登录系统
 * */
export const multipleTabsKey = "multiple-tabs";

/**
 * 获取`token`。
 * token 只存 localStorage（`user-info`）。原先还写一份非 HttpOnly cookie，
 * 既不比 localStorage 安全，又会随每个同源请求发给 Pages，故去掉。
 */
export function getToken(): DataInfo<number> {
  return storageLocal().getItem<DataInfo<number>>(userKey);
}

/** 登录标记 cookie 的属性：不随跨站请求发送；HTTPS 下只走安全连接（本地 http 开发不设 secure）。 */
function sessionCookieAttributes(): Cookies.CookieAttributes {
  return {
    sameSite: "strict",
    secure: typeof location !== "undefined" && location.protocol === "https:"
  };
}

export { ensureAccessToken as resolveAccessToken } from "./token-session";

/**
 * @description 设置`token`以及一些必要信息并采用无感刷新`token`方案
 * `accessToken`、`refreshToken`、`expires` 与 `avatar`、`username`、`nickname`、`roles`、`permissions`
 * 一起放在 key 为 `user-info` 的 localStorage 里；cookie 里只留 `multiple-tabs` 登录标记
 * （浏览器完全关闭后销毁，届时需重新登录）。
 */
export function setToken(data: DataInfo<Date> & { expiresAt?: number }) {
  const { accessToken, refreshToken } = data;
  const { isRemembered, loginDay } = useUserStoreHook();
  const expires = resolveExpiresMs({
    expires: data.expires,
    expiresAt: data.expiresAt,
    accessToken,
  });

  // 清掉旧版本留下的 token cookie
  Cookies.remove(TokenKey);

  Cookies.set(
    multipleTabsKey,
    "true",
    isRemembered
      ? { ...sessionCookieAttributes(), expires: loginDay }
      : sessionCookieAttributes()
  );

  function setUserKey({ avatar, username, nickname, roles, permissions }) {
    useUserStoreHook().SET_AVATAR(avatar);
    useUserStoreHook().SET_USERNAME(username);
    useUserStoreHook().SET_NICKNAME(nickname);
    useUserStoreHook().SET_ROLES(roles);
    useUserStoreHook().SET_PERMS(permissions);
    storageLocal().setItem(userKey, {
      accessToken,
      refreshToken,
      expires,
      expiresAt: expires,
      avatar,
      username,
      nickname,
      roles,
      permissions
    });
  }

  if (data.username && data.roles) {
    const { username, roles } = data;
    setUserKey({
      avatar: data?.avatar ?? "",
      username,
      nickname: data?.nickname ?? "",
      roles,
      permissions: data?.permissions ?? []
    });
  } else {
    const avatar =
      storageLocal().getItem<DataInfo<number>>(userKey)?.avatar ?? "";
    const username =
      storageLocal().getItem<DataInfo<number>>(userKey)?.username ?? "";
    const nickname =
      storageLocal().getItem<DataInfo<number>>(userKey)?.nickname ?? "";
    const roles =
      storageLocal().getItem<DataInfo<number>>(userKey)?.roles ?? [];
    const permissions =
      storageLocal().getItem<DataInfo<number>>(userKey)?.permissions ?? [];
    setUserKey({
      avatar,
      username,
      nickname,
      roles,
      permissions
    });
  }
}

/** 删除`token`以及key值为`user-info`的localStorage信息 */
export function removeToken() {
  Cookies.remove(TokenKey);
  Cookies.remove(multipleTabsKey);
  storageLocal().removeItem(userKey);
}

/** 格式化token（jwt格式） */
export const formatToken = (token: string): string => {
  return "Bearer " + token;
};

/** 是否有按钮级别的权限（根据登录接口返回的`permissions`字段进行判断）*/
export const hasPerms = (value: string | Array<string>): boolean => {
  if (!value) return false;
  const allPerms = "*:*:*";
  const { permissions } = useUserStoreHook();
  if (!permissions) return false;
  if (permissions.length === 1 && permissions[0] === allPerms) return true;
  const isAuths = isString(value)
    ? permissions.includes(value)
    : isIncludeAllChildren(value, permissions);
  return isAuths ? true : false;
};
