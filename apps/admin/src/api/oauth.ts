import {
  API_ROUTES,
  type OAuthLinkCompleteResponse,
  type OAuthLinkStartInput,
  type OAuthLinkStartResponse,
  type OAuthProvider,
  type OAuthProvidersResponse,
  type UserIdentityPublic
} from "@mb-browser/shared";
import { http } from "@/utils/http";
import { getAdminClientId } from "@/utils/client-id";
import type { UserResult } from "./user";

/** ADR-023：本部署已启用的第三方登录提供方（公开） */
export const getOAuthProvidersApi = () => {
  return http.request<OAuthProvidersResponse>(
    "get",
    API_ROUTES.auth.oauth.providers
  );
};

/** 一次性登录码 + PKCE verifier 换会话；响应与 `/login` 同结构 */
export const oauthExchangeApi = (data: {
  code: string;
  codeVerifier: string;
}) => {
  return http.request<UserResult>("post", API_ROUTES.auth.oauth.exchange, {
    data: { ...data, machineId: getAdminClientId() }
  });
};

/** 已登录用户发起绑定，返回提供方授权地址 */
export const oauthLinkStartApi = (
  provider: OAuthProvider,
  data: OAuthLinkStartInput
) => {
  return http.request<OAuthLinkStartResponse>(
    "post",
    API_ROUTES.auth.oauth.linkStart(provider),
    { data }
  );
};

/** 完成绑定 */
export const oauthLinkCompleteApi = (data: {
  code: string;
  codeVerifier: string;
}) => {
  return http.request<OAuthLinkCompleteResponse>(
    "post",
    API_ROUTES.auth.oauth.linkComplete,
    { data }
  );
};

/** 当前用户已绑定的身份 */
export const getOAuthIdentitiesApi = () => {
  return http.request<UserIdentityPublic[]>(
    "get",
    API_ROUTES.auth.oauth.identities
  );
};

/** 解绑；账号没有可用口令时 409 oauth_unlink_forbidden */
export const unlinkOAuthIdentityApi = (provider: OAuthProvider) => {
  return http.request<{ ok: boolean }>(
    "delete",
    API_ROUTES.auth.oauth.identity(provider)
  );
};
