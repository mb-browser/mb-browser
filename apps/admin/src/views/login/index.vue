<script setup lang="ts">
import Motion from "./utils/motion";
import { useRouter } from "vue-router";
import { useI18n } from "vue-i18n";
import { message } from "@/utils/message";
import { resolveApiErrorMessage } from "@/utils/api-error";
import { useLoginRules } from "./utils/rule";
import { ref, reactive, onMounted } from "vue";
import {
  isPasswordLoginEnabled,
  repoPageUrl,
  resolveDownloadsRepo,
  SOURCE_REPO,
  type OAuthProvider
} from "@mb-browser/shared";
import ClientDownloads from "./components/ClientDownloads.vue";
import { getOAuthProvidersApi } from "@/api/oauth";
import { axiosErrorInfo } from "@/utils/api-error";
import {
  OAUTH_KNOWN_ERROR_CODES,
  buildAdminRedirectUri,
  buildOAuthStartUrl,
  createPendingFlow,
  oauthErrorMessageKey,
  savePendingFlow,
  takeOAuthCallback
} from "@/utils/oauth-flow";
import { debounce } from "@pureadmin/utils";
import { useNav } from "@/layout/hooks/useNav";
import { useEventListener } from "@vueuse/core";
import type { FormInstance } from "element-plus";
import { useLayout } from "@/layout/hooks/useLayout";
import { useUserStoreHook } from "@/store/modules/user";
import { initRouter, getTopMenu } from "@/router/utils";
import { avatar } from "./utils/static";
import LayLanguage from "@/layout/components/lay-language/index.vue";
import { useRenderIcon } from "@/components/ReIcon/src/hooks";
import { useDataThemeChange } from "@/layout/hooks/useDataThemeChange";

import dayIcon from "@/assets/svg/day.svg?component";
import darkIcon from "@/assets/svg/dark.svg?component";
import Lock from "~icons/ri/lock-fill";
import User from "~icons/ri/user-3-fill";
import GithubFill from "~icons/ri/github-fill";

defineOptions({
  name: "Login"
});

const router = useRouter();
const { t, te } = useI18n();

function loginErrorText(
  code: string | undefined,
  status: number | undefined,
  fallbackKey: string
): string {
  return resolveApiErrorMessage(t, te, code, status, fallbackKey);
}
const loading = ref(false);
const disabled = ref(false);
const ruleFormRef = ref<FormInstance>();
const loginRules = useLoginRules();

const { initStorage } = useLayout();
initStorage();

const { dataTheme, overallStyle, dataThemeChange } = useDataThemeChange();
dataThemeChange(overallStyle.value);
const { title } = useNav();
const year = new Date().getFullYear();
// 开源项目源码地址：自建部署也指向上游仓库
const sourceRepoUrl = repoPageUrl(SOURCE_REPO);

const ruleForm = reactive({
  username: "",
  password: ""
});

/** 登录成功后的统一入口：挂动态路由，跳到首个菜单 */
function enterConsole() {
  return initRouter().then(() => {
    disabled.value = true;
    router
      .push(getTopMenu(true).path)
      .then(() => {
        message(t("shell.login.success"), { type: "success" });
      })
      .finally(() => (disabled.value = false));
  });
}

// 托管试用环境构建时设 VITE_PASSWORD_LOGIN=false：只保留 GitHub 登录
const passwordLogin = isPasswordLoginEnabled(
  import.meta.env.VITE_PASSWORD_LOGIN
);
// 「下载桌面客户端」：默认上游仓库的 Release，VITE_RELEASES_REPO=off 关闭，填 owner/name 换成 fork
const releasesRepo = resolveDownloadsRepo(import.meta.env.VITE_RELEASES_REPO);

// ---- ADR-023：GitHub 登录 ----
const oauthProviders = ref<OAuthProvider[]>([]);
const providersLoading = ref(true);
const oauthLoading = ref(false);
// 回跳后正在换会话（区别于发起跳转时的 loading）
const oauthCompleting = ref(false);

/** OAuth 失败文案：已知码给专门说明，其余按 code / status 走通用解析 */
function oauthErrorText(code: string | undefined, status?: number): string {
  if (code && (OAUTH_KNOWN_ERROR_CODES as readonly string[]).includes(code))
    return t(oauthErrorMessageKey(code));
  return loginErrorText(code, status, "shell.login.oauth.failed");
}

async function loadOAuthProviders() {
  providersLoading.value = true;
  try {
    const res = await getOAuthProvidersApi();
    oauthProviders.value = (res?.providers ?? []).map(item => item.id);
  } catch {
    // 拿不到：口令模式只显示表单；GitHub-only 模式显示重试
    oauthProviders.value = [];
  } finally {
    providersLoading.value = false;
  }
}

/** 整页跳到 API 的 start；state / verifier 存 sessionStorage，回跳后由 completeOAuthLogin 核对 */
async function startOAuthLogin(provider: OAuthProvider) {
  oauthLoading.value = true;
  try {
    const { flow, codeChallenge } = await createPendingFlow("login", provider);
    savePendingFlow(window.sessionStorage, flow);
    window.location.assign(
      buildOAuthStartUrl({
        apiBase: import.meta.env.VITE_API_BASE_URL,
        provider,
        redirectUri: buildAdminRedirectUri(
          window.location.origin,
          import.meta.env.BASE_URL
        ),
        state: flow.state,
        codeChallenge
      })
    );
  } catch {
    oauthLoading.value = false;
    message(t("shell.login.oauth.failed"), { type: "error" });
  }
}

async function completeOAuthLogin() {
  const result = takeOAuthCallback(window.sessionStorage, "login");
  if (!result) return;
  if (result.kind === "error") {
    message(oauthErrorText(result.code), { type: "error" });
    return;
  }
  oauthLoading.value = true;
  oauthCompleting.value = true;
  try {
    const res = await useUserStoreHook().loginByOAuthCode({
      code: result.code,
      codeVerifier: result.verifier
    });
    if (res?.success) await enterConsole();
    else message(oauthErrorText(res?.code), { type: "error" });
  } catch (error) {
    const info = axiosErrorInfo(error);
    message(
      !info || info.network
        ? t("mbbrowser.errors.network")
        : oauthErrorText(info.code, info.status),
      { type: "error" }
    );
  } finally {
    oauthLoading.value = false;
    oauthCompleting.value = false;
  }
}

onMounted(() => {
  void completeOAuthLogin();
  void loadOAuthProviders();
});

const onLogin = async (formEl: FormInstance | undefined) => {
  if (!formEl) return;
  await formEl.validate(valid => {
    if (valid) {
      loading.value = true;
      useUserStoreHook()
        .loginByUsername({
          username: ruleForm.username,
          password: ruleForm.password
        })
        .then(res => {
          if (res.success) {
            // 获取后端路由
            return enterConsole();
          } else {
            message(
              loginErrorText(res.code, undefined, "shell.login.failed"),
              {
                type: "error"
              }
            );
          }
        })
        .catch(error => {
          const status: number | undefined = error?.response?.status;
          const code: string | undefined = error?.response?.data?.code;
          message(
            status === undefined && !code
              ? t("mbbrowser.errors.network")
              : loginErrorText(code, status, "shell.login.failed"),
            { type: "error" }
          );
        })
        .finally(() => (loading.value = false));
    }
  });
};

const immediateDebounce: any = debounce(
  formRef => onLogin(formRef),
  1000,
  true
);

useEventListener(document, "keydown", ({ code }) => {
  if (
    passwordLogin &&
    ["Enter", "NumpadEnter"].includes(code) &&
    !disabled.value &&
    !loading.value
  )
    immediateDebounce(ruleFormRef.value);
});
</script>

<template>
  <div class="login-page" :class="{ 'login-page--wide': releasesRepo }">
    <header class="login-topbar">
      <div class="flex-c">
        <LayLanguage compact />
        <el-switch
          v-model="dataTheme"
          inline-prompt
          class="ml-3"
          :active-icon="dayIcon"
          :inactive-icon="darkIcon"
          @change="dataThemeChange"
        />
      </div>
    </header>

    <main class="login-main">
      <Motion>
        <section class="login-hero">
          <avatar class="login-hero__logo" />
          <h1 class="login-hero__title">{{ title }}</h1>
          <p class="login-hero__tagline">{{ t("shell.login.tagline") }}</p>
        </section>
      </Motion>

      <Motion :delay="100">
        <el-card class="login-card" shadow="never">
          <h2 class="login-card__title">{{ t("shell.login.signInTitle") }}</h2>

          <el-form
            v-if="passwordLogin"
            ref="ruleFormRef"
            :model="ruleForm"
            :rules="loginRules"
            size="large"
          >
            <el-form-item
              :rules="[
                {
                  required: true,
                  message: t('shell.login.usernameRequired'),
                  trigger: 'blur'
                }
              ]"
              prop="username"
            >
              <el-input
                v-model="ruleForm.username"
                clearable
                :placeholder="t('shell.login.username')"
                :prefix-icon="useRenderIcon(User)"
              />
            </el-form-item>

            <el-form-item prop="password">
              <el-input
                v-model="ruleForm.password"
                clearable
                show-password
                :placeholder="t('shell.login.password')"
                :prefix-icon="useRenderIcon(Lock)"
              />
            </el-form-item>

            <el-button
              class="w-full"
              size="large"
              type="primary"
              :loading="loading"
              :disabled="disabled"
              @click="onLogin(ruleFormRef)"
            >
              {{ t("shell.login.submit") }}
            </el-button>
          </el-form>

          <template v-if="oauthProviders.includes('github') || oauthCompleting">
            <el-divider v-if="passwordLogin">
              <span class="text-xs text-gray-400">
                {{ t("shell.login.or") }}
              </span>
            </el-divider>
            <el-button
              class="login-card__github"
              size="large"
              :type="passwordLogin ? 'default' : 'primary'"
              :icon="useRenderIcon(GithubFill)"
              :loading="oauthLoading"
              :disabled="disabled || loading"
              data-testid="login-github"
              @click="startOAuthLogin('github')"
            >
              {{
                oauthCompleting
                  ? t("shell.login.oauth.processing")
                  : t("shell.login.oauth.github")
              }}
            </el-button>
          </template>

          <!-- GitHub-only 时拿不到登录方式（网络或服务端未配置）：给出重试，避免空白卡片 -->
          <div
            v-else-if="!passwordLogin"
            class="login-card__unavailable"
            data-testid="login-oauth-unavailable"
          >
            <p role="status">
              {{
                providersLoading
                  ? t("shell.login.oauth.loading")
                  : t("shell.login.oauth.unavailable")
              }}
            </p>
            <el-button
              v-if="!providersLoading"
              class="w-full"
              size="large"
              data-testid="login-oauth-retry"
              @click="loadOAuthProviders"
            >
              {{ t("shell.login.oauth.retry") }}
            </el-button>
          </div>

          <p
            v-if="!passwordLogin"
            class="login-card__hint"
            data-testid="login-admin-hint"
          >
            {{ t("shell.login.oauth.adminHint") }}
          </p>
        </el-card>
      </Motion>

      <Motion v-if="releasesRepo" :delay="200" class="login-downloads">
        <ClientDownloads :repo="releasesRepo" />
      </Motion>
    </main>

    <footer class="login-footer">
      <span>© {{ year }} {{ title }}</span>
      <a
        class="login-footer__repo"
        :href="sourceRepoUrl"
        target="_blank"
        rel="noopener noreferrer"
        data-testid="login-source-link"
      >
        <component :is="useRenderIcon(GithubFill)" />
        {{ t("shell.login.sourceCode") }}
      </a>
    </footer>
  </div>
</template>

<style scoped>
.login-page {
  display: flex;
  flex-direction: column;
  min-height: 100vh;
  background: var(--el-bg-color-page);
}

.login-topbar {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  padding: 16px 28px;
}

.login-main {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  width: 100%;
  max-width: 808px;
  padding: 24px 24px 48px;
  margin: 0 auto;
}

.login-page:not(.login-page--wide) .login-main {
  justify-content: center;
  padding-bottom: 96px;
}

/* Motion 会包一层 div：撑满栏宽，否则在居中的 flex 列里会缩到内容宽度 */
.login-main > div {
  width: 100%;
}

.login-hero {
  text-align: center;
}

.login-hero__logo {
  display: block;
  width: 56px;
  height: 56px;
  margin: 0 auto;
}

.login-hero__title {
  margin: 16px 0 8px;
  font-size: 28px;
  font-weight: 700;
  line-height: 1.2;
  color: var(--el-text-color-primary);
}

.login-hero__tagline {
  margin: 0;
  font-size: 14px;
  line-height: 1.6;
  color: var(--el-text-color-secondary);
}

/* 与下载卡片网格同宽：上下左右边缘对齐 */
.login-card {
  --el-card-padding: 28px 24px;

  width: 100%;
  margin-top: 28px;
  border-radius: 12px;
}

.login-card :deep(.el-card__body) {
  display: flex;
  flex-direction: column;
  align-items: center;
}

.login-card :deep(.el-form),
.login-card__github,
.login-card__unavailable {
  width: 100%;
  max-width: 320px;
}

.login-card .el-divider {
  max-width: 320px;
}

.login-card__title {
  margin: 0 0 20px;
  font-size: 16px;
  font-weight: 600;
  color: var(--el-text-color-primary);
  text-align: center;
}

.login-card__unavailable p {
  margin: 0 0 12px;
  font-size: 13px;
  color: var(--el-text-color-secondary);
  text-align: center;
}

.login-card__hint {
  max-width: 420px;
  margin: 14px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--el-text-color-secondary);
  text-align: center;
}

.login-downloads {
  width: 100%;
  margin-top: 40px;
}

.login-footer {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: center;
  padding: 0 0 20px;
  font-size: 12px;
  color: var(--el-text-color-placeholder);
}

.login-footer__repo {
  display: inline-flex;
  gap: 4px;
  align-items: center;
  color: inherit;
  text-decoration: none;
}

.login-footer__repo:hover {
  color: var(--el-color-primary);
}

@media (width <= 760px) {
  .login-topbar {
    padding: 14px 16px;
  }

  .login-main {
    padding-top: 16px;
  }

  .login-hero__title {
    font-size: 28px;
  }
}
</style>

<style lang="scss" scoped>
:deep(.el-input-group__append, .el-input-group__prepend) {
  padding: 0;
}
</style>
