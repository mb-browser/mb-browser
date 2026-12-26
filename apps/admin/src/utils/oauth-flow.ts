import {
  API_ROUTES,
  OAUTH_STATE_TTL_SECONDS,
  computePkceChallenge,
  generateOAuthRandom,
  type OAuthProvider
} from "@mb-browser/shared";

/**
 * ADR-023：Admin 端 GitHub 登录 / 绑定的纯逻辑。
 *
 * 流程：发起时把 { intent, state, verifier } 存进 sessionStorage，整页跳到 API；
 * API 回跳到 redirect_uri（Admin 站点根路径）并附 `?code=&state=` 或 `?error=&state=`。
 * 回跳参数在路由创建前由 `oauth-callback-capture.ts` 收走（hash 路由会把 search 当作 base 一直带着），
 * 再由登录页（login）或账号页（link）调用 `takeOAuthCallback` 核对 state。
 */

export type OAuthIntent = "login" | "link";

export interface PendingOAuthFlow {
  intent: OAuthIntent;
  provider: OAuthProvider;
  state: string;
  verifier: string;
  /** 毫秒时间戳；超过 API 的 state 有效期即视为作废 */
  createdAt: number;
}

export interface OAuthCallbackParams {
  code?: string;
  error?: string;
  state: string;
}

export type OAuthCallbackResult =
  | { kind: "code"; code: string; verifier: string; provider: OAuthProvider }
  | { kind: "error"; code: string };

export const OAUTH_PENDING_KEY = "mb-admin-oauth-pending";
export const OAUTH_CALLBACK_KEY = "mb-admin-oauth-callback";

/** 回跳后各意图落到的页面 */
export const OAUTH_LANDING_ROUTES: Record<OAuthIntent, string> = {
  login: "/login",
  link: "/mbbrowser/account"
};

/** Admin 会单独给出友好文案的错误码；其余一律显示通用失败。 */
export const OAUTH_KNOWN_ERROR_CODES = [
  "account_pending",
  "account_disabled",
  "trial_expired",
  "trial_closed",
  "admin_only",
  "rate_limited",
  "oauth_disabled",
  "oauth_invalid_redirect",
  "oauth_state_invalid",
  "oauth_code_invalid",
  "oauth_access_denied",
  "oauth_provider_error",
  "oauth_account_too_new",
  "oauth_identity_in_use",
  "oauth_identity_exists",
  "oauth_identity_not_found",
  "oauth_unlink_forbidden"
] as const;

const KNOWN_ERROR_SET = new Set<string>(OAUTH_KNOWN_ERROR_CODES);

/** 错误码 → i18n key；未知码（含回跳里被篡改的值）落到通用失败文案。 */
export function oauthErrorMessageKey(code: string | undefined): string {
  // 通用文案「该操作仅限管理员」放在登录场景不够清楚，单独说明
  if (code === "admin_only") return "shell.login.oauth.adminOnly";
  if (code && KNOWN_ERROR_SET.has(code))
    return `mbbrowser.errors.codes.${code}`;
  return "shell.login.oauth.failed";
}

/**
 * Admin 站点的回跳地址：站点来源 + 部署 base（index.html 所在路径）。
 * 不能带 #fragment（API 拒绝，而且登录码以查询参数附加），所以 hash 路由下也只到根路径。
 */
export function buildAdminRedirectUri(origin: string, baseUrl: string): string {
  const base = baseUrl.startsWith("/") ? baseUrl : `/${baseUrl}`;
  return new URL(base, origin).toString();
}

/** API 地址前缀：同源代理时为空串（走 Pages Functions），直连时为 VITE_API_BASE_URL。 */
export function normalizeApiBase(apiBase: string | undefined): string {
  return (apiBase ?? "").trim().replace(/\/+$/, "");
}

/** `GET /api/auth/oauth/:provider/start` 的整页跳转地址。 */
export function buildOAuthStartUrl(input: {
  apiBase: string | undefined;
  provider: OAuthProvider;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const query = new URLSearchParams({
    client: "admin",
    redirect_uri: input.redirectUri,
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: "S256"
  });
  return `${normalizeApiBase(input.apiBase)}${API_ROUTES.auth.oauth.start(input.provider)}?${query.toString()}`;
}

/** 生成 state + PKCE verifier / challenge，记录待回跳的流程。 */
export async function createPendingFlow(
  intent: OAuthIntent,
  provider: OAuthProvider,
  now: number = Date.now()
): Promise<{ flow: PendingOAuthFlow; codeChallenge: string }> {
  const flow: PendingOAuthFlow = {
    intent,
    provider,
    state: generateOAuthRandom(),
    verifier: generateOAuthRandom(),
    createdAt: now
  };
  return { flow, codeChallenge: await computePkceChallenge(flow.verifier) };
}

/** 从 location.search 识别回跳参数；必须有 state，且有 code 或 error 之一。 */
export function parseOAuthCallback(search: string): OAuthCallbackParams | null {
  const params = new URLSearchParams(search);
  const state = params.get("state");
  const code = params.get("code");
  const error = params.get("error");
  if (!state || (!code && !error)) return null;
  return {
    state,
    ...(code ? { code } : {}),
    ...(error ? { error } : {})
  };
}

/** 去掉回跳参数后的查询串（保留其它无关参数）。 */
export function stripOAuthCallbackParams(search: string): string {
  const params = new URLSearchParams(search);
  for (const key of ["code", "state", "error"]) params.delete(key);
  const rest = params.toString();
  return rest ? `?${rest}` : "";
}

/**
 * 回跳后改写成的地址：hash 路由 → `<path><rest>#<landing>`；h5 路由 → `<routerBase><landing><rest>`。
 * historyMode 即 VITE_ROUTER_HISTORY（`hash` / `h5` / `hash,base` / `h5,base`）。
 */
export function buildLandingUrl(input: {
  pathname: string;
  search: string;
  historyMode: string | undefined;
  landing: string;
}): string {
  const rest = stripOAuthCallbackParams(input.search);
  const [mode, routerBase] = (input.historyMode ?? "hash").split(",");
  if (mode !== "h5") return `${input.pathname}${rest}#${input.landing}`;
  const base = (routerBase ?? "").replace(/\/+$/, "");
  return `${base}${input.landing}${rest}`;
}

/** 核对回跳与本地记录：state、意图、时效。纯函数，不读写存储。 */
export function resolveOAuthCallback(input: {
  callback: OAuthCallbackParams | null;
  pending: PendingOAuthFlow | null;
  intent: OAuthIntent;
  now?: number;
}): OAuthCallbackResult | null {
  const { callback, pending, intent } = input;
  if (!callback) return null;
  const now = input.now ?? Date.now();
  if (
    !pending ||
    pending.intent !== intent ||
    pending.state !== callback.state ||
    now - pending.createdAt > OAUTH_STATE_TTL_SECONDS * 1000
  )
    return { kind: "error", code: "oauth_state_invalid" };
  if (callback.error) {
    // 回跳参数来自地址栏，只接受形如错误码的值，避免把任意文本带进界面
    return {
      kind: "error",
      code: /^[a-z_]{1,64}$/.test(callback.error)
        ? callback.error
        : "oauth_provider_error"
    };
  }
  if (!callback.code) return { kind: "error", code: "oauth_code_invalid" };
  return {
    kind: "code",
    code: callback.code,
    verifier: pending.verifier,
    provider: pending.provider
  };
}

function readJson<T>(storage: Storage, key: string): T | null {
  try {
    const raw = storage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function savePendingFlow(
  storage: Storage,
  flow: PendingOAuthFlow
): void {
  storage.setItem(OAUTH_PENDING_KEY, JSON.stringify(flow));
  storage.removeItem(OAUTH_CALLBACK_KEY);
}

export function readPendingFlow(storage: Storage): PendingOAuthFlow | null {
  return readJson<PendingOAuthFlow>(storage, OAUTH_PENDING_KEY);
}

export function clearPendingFlow(storage: Storage): void {
  storage.removeItem(OAUTH_PENDING_KEY);
}

/**
 * 启动早期调用：地址栏带回跳参数时收进 sessionStorage，并返回去掉参数后应改写成的地址。
 * 没有回跳参数返回 null。
 */
export function captureOAuthCallback(input: {
  storage: Storage;
  pathname: string;
  search: string;
  historyMode: string | undefined;
}): string | null {
  const callback = parseOAuthCallback(input.search);
  if (!callback) return null;
  input.storage.setItem(OAUTH_CALLBACK_KEY, JSON.stringify(callback));
  const intent = readPendingFlow(input.storage)?.intent ?? "login";
  return buildLandingUrl({
    pathname: input.pathname,
    search: input.search,
    historyMode: input.historyMode,
    landing: OAUTH_LANDING_ROUTES[intent]
  });
}

/**
 * 落地页调用：取出并清除回跳与本地记录（一次性），返回核对结果。
 * 意图不匹配时不动存储，留给对应页面处理。
 */
export function takeOAuthCallback(
  storage: Storage,
  intent: OAuthIntent,
  now: number = Date.now()
): OAuthCallbackResult | null {
  const callback = readJson<OAuthCallbackParams>(storage, OAUTH_CALLBACK_KEY);
  if (!callback) return null;
  const pending = readPendingFlow(storage);
  if (pending && pending.intent !== intent) return null;
  storage.removeItem(OAUTH_CALLBACK_KEY);
  clearPendingFlow(storage);
  return resolveOAuthCallback({ callback, pending, intent, now });
}
