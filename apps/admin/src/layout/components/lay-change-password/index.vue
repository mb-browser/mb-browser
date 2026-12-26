<script setup lang="ts">
import { onBeforeUnmount, onMounted, reactive, ref } from "vue";
import { useI18n } from "vue-i18n";
import { resolveApiErrorMessage } from "@/utils/api-error";
import type { FormInstance, FormRules } from "element-plus";
import { checkPasswordPolicy, PASSWORD_MIN_LENGTH } from "@mb-browser/shared";
import { emitter } from "@/utils/mitt";
import { changePasswordApi } from "@/api/user";
import { useUserStoreHook } from "@/store/modules/user";
import { message } from "@/utils/message";

defineOptions({ name: "LayChangePassword" });

const { t, te } = useI18n();
const visible = ref(false);
const saving = ref(false);
const formRef = ref<FormInstance>();

const form = reactive({
  currentPassword: "",
  newPassword: "",
  confirmPassword: ""
});

const rules: FormRules = {
  currentPassword: [
    {
      required: true,
      message: () => t("mbbrowser.account.currentPasswordRequired"),
      trigger: "blur"
    }
  ],
  newPassword: [
    {
      required: true,
      message: () => t("mbbrowser.account.newPasswordRequired"),
      trigger: "blur"
    },
    {
      // 与服务端共用 shared 的口令规则
      validator: (_rule, value, callback) => {
        const violation = checkPasswordPolicy(value);
        if (violation)
          callback(
            new Error(
              t(`mbbrowser.passwordPolicy.${violation}`, {
                min: PASSWORD_MIN_LENGTH
              })
            )
          );
        else callback();
      },
      trigger: "blur"
    }
  ],
  confirmPassword: [
    {
      required: true,
      message: () => t("mbbrowser.account.confirmPasswordRequired"),
      trigger: "blur"
    },
    {
      validator: (_rule, value, callback) => {
        if (value !== form.newPassword)
          callback(new Error(t("mbbrowser.account.passwordMismatch")));
        else callback();
      },
      trigger: "blur"
    }
  ]
};

function resetForm() {
  form.currentPassword = "";
  form.newPassword = "";
  form.confirmPassword = "";
  formRef.value?.clearValidate();
}

function openDialog() {
  resetForm();
  visible.value = true;
}

async function submit() {
  if (!formRef.value) return;
  await formRef.value.validate(async valid => {
    if (!valid) return;
    saving.value = true;
    try {
      await changePasswordApi({
        currentPassword: form.currentPassword,
        newPassword: form.newPassword
      });
      visible.value = false;
      message(t("mbbrowser.account.passwordChanged"), { type: "success" });
      useUserStoreHook().logOut();
    } catch (e) {
      const response = (e as { response?: { status?: number; data?: { code?: string } } })
        ?.response;
      message(
        resolveApiErrorMessage(t, te, response?.data?.code, response?.status, "mbbrowser.common.saveFailed"),
        { type: "error" }
      );
    } finally {
      saving.value = false;
    }
  });
}

onMounted(() => {
  emitter.on("openChangePassword", openDialog);
});

onBeforeUnmount(() => {
  emitter.off("openChangePassword", openDialog);
});
</script>

<template>
  <el-dialog
    v-model="visible"
    :title="t('mbbrowser.account.changePasswordTitle')"
    width="420px"
    destroy-on-close
    @closed="resetForm"
  >
    <el-form
      ref="formRef"
      :model="form"
      :rules="rules"
      label-width="120px"
      @submit.prevent="submit"
    >
      <el-form-item
        :label="t('mbbrowser.account.currentPassword')"
        prop="currentPassword"
      >
        <el-input
          v-model="form.currentPassword"
          type="password"
          show-password
          autocomplete="current-password"
        />
      </el-form-item>
      <el-form-item :label="t('mbbrowser.account.newPassword')" prop="newPassword">
        <el-input
          v-model="form.newPassword"
          type="password"
          show-password
          autocomplete="new-password"
        />
        <p class="mt-1 text-xs text-gray-500">
          {{ t("mbbrowser.passwordPolicy.hint", { min: PASSWORD_MIN_LENGTH }) }}
        </p>
      </el-form-item>
      <el-form-item
        :label="t('mbbrowser.account.confirmPassword')"
        prop="confirmPassword"
      >
        <el-input
          v-model="form.confirmPassword"
          type="password"
          show-password
          autocomplete="new-password"
        />
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="visible = false">
        {{ t("mbbrowser.common.cancel") }}
      </el-button>
      <el-button type="primary" :loading="saving" @click="submit">
        {{ t("mbbrowser.common.save") }}
      </el-button>
    </template>
  </el-dialog>
</template>
