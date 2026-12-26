import { reactive } from "vue";
import { useI18n } from "vue-i18n";
import type { FormRules } from "element-plus";

/**
 * 登录校验：只要求非空。
 * 口令强度规则只属于「设置口令」的入口（shared 的 checkPasswordPolicy）；登录页再套一层，
 * 规则一旦收紧，按旧规则设下的口令就连登录请求都发不出去。
 * 提示文案取自 i18n，需在组件 setup 中调用。
 */
export function useLoginRules() {
  const { t } = useI18n();

  return reactive<FormRules>({
    password: [
      {
        validator: (_rule, value, callback) => {
          if (typeof value !== "string" || value === "") {
            callback(new Error(t("shell.login.passwordRequired")));
          } else {
            callback();
          }
        },
        trigger: "blur"
      }
    ]
  });
}
