import {
  API_ROUTES,
  type AdminUserApproveInput,
  type AdminUserPublic,
  type AdminUserTrialInput,
  type TrialSettings,
  type TrialSettingsInput,
  type UserStatus
} from "@mb-browser/shared";
import { http } from "@/utils/http";

/**
 * ADR-023 新增的用户管理 / 试用接口。core 的 ApiClient 尚未覆盖这些路由，
 * Admin 作为 HTTP 壳直接调用，不加业务规则。
 */

/** 用户列表；status 为空 = 全部，`pending` = 待审批 */
export const listAdminUsersApi = (status?: UserStatus) => {
  return http.request<AdminUserPublic[]>("get", API_ROUTES.admin.users.list, {
    params: status ? { status } : undefined
  });
};

/** 放行 pending 账号；trial 默认 true（开始试用期） */
export const approveUserApi = (id: string, data: AdminUserApproveInput) => {
  return http.request<AdminUserPublic>(
    "post",
    API_ROUTES.admin.users.approve(id),
    { data }
  );
};

/** 拒绝 pending 账号 → disabled */
export const rejectUserApi = (id: string) => {
  return http.request<AdminUserPublic>(
    "post",
    API_ROUTES.admin.users.reject(id),
    { data: {} }
  );
};

/** 设置 / 延长 / 清空试用到期（trialExpiresAt 与 extendDays 二选一） */
export const setUserTrialApi = (id: string, data: AdminUserTrialInput) => {
  return http.request<AdminUserPublic>(
    "put",
    API_ROUTES.admin.users.trial(id),
    {
      data
    }
  );
};

export const getTrialSettingsApi = () => {
  return http.request<TrialSettings>("get", API_ROUTES.admin.settings.trial);
};

export const updateTrialSettingsApi = (data: TrialSettingsInput) => {
  return http.request<TrialSettings>("put", API_ROUTES.admin.settings.trial, {
    data
  });
};
