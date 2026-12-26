<script setup lang="ts">
import Motion from "./utils/motion";
import { useRouter } from "vue-router";
import { useI18n } from "vue-i18n";
import { message } from "@/utils/message";
import { resolveApiErrorMessage } from "@/utils/api-error";
import { useLoginRules } from "./utils/rule";
import { ref, reactive, toRaw, onMounted } from "vue";
import type { OAuthProvider } from "@mb-browser/shared";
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
import { bg, avatar, illustration } from "./utils/static";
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

// ---- ADR-023：GitHub 登录 ----
const oauthProviders = ref<OAuthProvider[]>([]);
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
  try {
    const res = await getOAuthProvidersApi();
    oauthProviders.value = (res?.providers ?? []).map(item => item.id);
  } catch {
    // 拿不到就只显示口令登录
    oauthProviders.value = [];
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
    ["Enter", "NumpadEnter"].includes(code) &&
    !disabled.value &&
    !loading.value
  )
    immediateDebounce(ruleFormRef.value);
});
</script>

<template>
  <div class="select-none">
    <img :src="bg" class="wave" />
    <div class="flex-c absolute right-5 top-3">
      <!-- 语言 -->
      <LayLanguage compact />
      <!-- 主题 -->
      <el-switch
        v-model="dataTheme"
        inline-prompt
        class="ml-3"
        :active-icon="dayIcon"
        :inactive-icon="darkIcon"
        @change="dataThemeChange"
      />
    </div>
    <div class="login-container">
      <div class="img">
        <component :is="toRaw(illustration)" />
      </div>
      <div class="login-box">
        <div class="login-form">
          <avatar class="avatar" />
          <Motion>
            <h2 class="outline-hidden">{{ title }}</h2>
          </Motion>

          <el-form
            ref="ruleFormRef"
            :model="ruleForm"
            :rules="loginRules"
            size="large"
          >
            <Motion :delay="100">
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
            </Motion>

            <Motion :delay="150">
              <el-form-item prop="password">
                <el-input
                  v-model="ruleForm.password"
                  clearable
                  show-password
                  :placeholder="t('shell.login.password')"
                  :prefix-icon="useRenderIcon(Lock)"
                />
              </el-form-item>
            </Motion>

            <Motion :delay="250">
              <el-button
                class="w-full mt-4!"
                size="default"
                type="primary"
                :loading="loading"
                :disabled="disabled"
                @click="onLogin(ruleFormRef)"
              >
                {{ t("shell.login.submit") }}
              </el-button>
            </Motion>
          </el-form>

          <Motion
            v-if="oauthProviders.includes('github') || oauthCompleting"
            :delay="300"
          >
            <el-divider>
              <span class="text-xs text-gray-400">
                {{ t("shell.login.or") }}
              </span>
            </el-divider>
            <el-button
              class="w-full"
              size="default"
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
          </Motion>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
@import url("@/style/login.css");
</style>

<style lang="scss" scoped>
:deep(.el-input-group__append, .el-input-group__prepend) {
  padding: 0;
}
</style>
