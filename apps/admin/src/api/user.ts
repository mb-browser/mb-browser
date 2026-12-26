import { http } from "@/utils/http";
import { getAdminClientId } from "@/utils/client-id";

export type UserResult = {
  success: boolean;
  message?: string;
  code?: string;
  data: {
    /** 头像 */
    avatar: string;
    /** 用户名 */
    username: string;
    /** 昵称 */
    nickname: string;
    /** 当前登录用户的角色 */
    roles: Array<string>;
    /** 按钮级别权限 */
    permissions: Array<string>;
    /** `token` */
    accessToken: string;
    /** 用于调用刷新`accessToken`的接口时所需的`token` */
    refreshToken: string;
    /** `accessToken`的过期时间（格式'xxxx/xx/xx xx:xx:xx'） */
    expires: Date;
    expiresAt?: number;
  };
};

export type RefreshTokenResult = {
  success: boolean;
  data: {
    /** `token` */
    accessToken: string;
    /** 用于调用刷新`accessToken`的接口时所需的`token` */
    refreshToken: string;
    /** `accessToken`的过期时间（格式'xxxx/xx/xx xx:xx:xx'） */
    expires: Date;
    expiresAt?: number;
  };
};

/** 登录（Admin 控制台仅允许 administrator） */
export const getLogin = (data?: object) => {
  return http.request<UserResult>("post", "/login", {
    data: {
      audience: "admin",
      clientType: "admin",
      machineId: getAdminClientId(),
      ...(data ?? {})
    }
  });
};

/** 刷新`token` */
export const refreshTokenApi = (data?: object) => {
  return http.request<RefreshTokenResult>("post", "/refresh-token", {
    data: { audience: "admin", ...(data ?? {}) }
  });
};

/** 撤销服务端当前会话（凭 access token） */
export const logoutApi = () => {
  return http.request<{ ok: boolean }>("post", "/api/auth/logout");
};

/** 修改当前登录用户密码 */
export const changePasswordApi = (data: {
  currentPassword: string;
  newPassword: string;
}) => {
  return http.request<{ ok: boolean }>("post", "/api/auth/change-password", {
    data
  });
};
