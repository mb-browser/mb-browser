import { defineStore } from "pinia";
import {
  type userType,
  store,
  router,
  resetRouter,
  routerArrays,
  storageLocal
} from "../utils";
import {
  type UserResult,
  type RefreshTokenResult,
  getLogin,
  logoutApi,
  refreshTokenApi
} from "@/api/user";
import { oauthExchangeApi } from "@/api/oauth";
import { useMultiTagsStoreHook } from "./multiTags";
import { type DataInfo, setToken, removeToken, userKey } from "@/utils/auth";
import { resetSessionExpiry } from "@/utils/session-expiry";

export const useUserStore = defineStore("pure-user", {
  state: (): userType => ({
    // 头像
    avatar: storageLocal().getItem<DataInfo<number>>(userKey)?.avatar ?? "",
    // 用户名
    username: storageLocal().getItem<DataInfo<number>>(userKey)?.username ?? "",
    // 昵称
    nickname: storageLocal().getItem<DataInfo<number>>(userKey)?.nickname ?? "",
    // 页面级别权限
    roles: storageLocal().getItem<DataInfo<number>>(userKey)?.roles ?? [],
    // 按钮级别权限
    permissions:
      storageLocal().getItem<DataInfo<number>>(userKey)?.permissions ?? [],
    // 是否勾选了登录页的免登录
    isRemembered: false,
    // 登录页的免登录存储几天，默认7天
    loginDay: 7
  }),
  actions: {
    /** 存储头像 */
    SET_AVATAR(avatar: string) {
      this.avatar = avatar;
    },
    /** 存储用户名 */
    SET_USERNAME(username: string) {
      this.username = username;
    },
    /** 存储昵称 */
    SET_NICKNAME(nickname: string) {
      this.nickname = nickname;
    },
    /** 存储角色 */
    SET_ROLES(roles: Array<string>) {
      this.roles = roles;
    },
    /** 存储按钮级别权限 */
    SET_PERMS(permissions: Array<string>) {
      this.permissions = permissions;
    },
    /** 存储是否勾选了登录页的免登录 */
    SET_ISREMEMBERED(bool: boolean) {
      this.isRemembered = bool;
    },
    /** 设置登录页的免登录存储几天 */
    SET_LOGINDAY(value: number) {
      this.loginDay = Number(value);
    },
    /** 登入 */
    async loginByUsername(data) {
      return new Promise<UserResult>((resolve, reject) => {
        getLogin(data)
          .then(data => {
            if (data?.success) {
              setToken(data.data);
              resetSessionExpiry();
            }
            resolve(data);
          })
          .catch(error => {
            reject(error);
          });
      });
    },
    /** ADR-023：第三方登录回跳后用一次性登录码换会话，成功时与口令登录一样落 token */
    async loginByOAuthCode(data: { code: string; codeVerifier: string }) {
      const res = await oauthExchangeApi(data);
      if (res?.success) {
        setToken(res.data);
        resetSessionExpiry();
      }
      return res;
    },
    /**
     * 用户主动登出——先撤销服务端会话，失败（离线、已过期）不阻塞本地清理。
     */
    async logOutWithServer() {
      try {
        await logoutApi();
      } catch {
        // 本地清理照常进行
      }
      this.logOut();
    },
    /** 前端登出（不调用接口；会话已失效时使用） */
    logOut() {
      this.username = "";
      this.roles = [];
      this.permissions = [];
      removeToken();
      useMultiTagsStoreHook().handleTags("equal", [...routerArrays]);
      resetRouter();
      router.push("/login");
    },
    /** 刷新`token`；失败（含非成功体）一律抛给调用方判定，不再悬挂 */
    async handRefreshToken(data): Promise<RefreshTokenResult> {
      const res = await refreshTokenApi(data);
      if (res?.success && res.data) setToken(res.data);
      return res;
    }
  }
});

export function useUserStoreHook() {
  return useUserStore(store);
}
