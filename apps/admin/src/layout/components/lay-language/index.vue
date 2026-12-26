<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { setLocale, type MbBrowserLocale } from "@/plugins/mbbrowser-i18n";
import TranslateIcon from "~icons/ri/translate-2";

withDefaults(defineProps<{ compact?: boolean }>(), { compact: false });

const { t, locale } = useI18n();

const currentLocale = computed<MbBrowserLocale>(() =>
  locale.value === "zh" ? "zh" : "en"
);

const currentLabel = computed(() =>
  t(
    currentLocale.value === "zh"
      ? "mbbrowser.language.zh"
      : "mbbrowser.language.en"
  )
);

function onCommand(value: string) {
  if (value === "zh" || value === "en") setLocale(value);
}
</script>

<template>
  <el-dropdown trigger="click" placement="bottom-end" @command="onCommand">
    <span
      :class="[
        'language-switcher',
        compact ? 'language-switcher-compact' : 'navbar-bg-hover'
      ]"
      :title="t('mbbrowser.language.label')"
    >
      <IconifyIconOffline
        :icon="TranslateIcon"
        class="language-switcher-icon"
      />
      <span v-if="!compact" class="language-switcher-label">
        {{ currentLabel }}
      </span>
    </span>
    <template #dropdown>
      <el-dropdown-menu>
        <el-dropdown-item command="zh" :disabled="currentLocale === 'zh'">
          {{ t("mbbrowser.language.zh") }}
        </el-dropdown-item>
        <el-dropdown-item command="en" :disabled="currentLocale === 'en'">
          {{ t("mbbrowser.language.en") }}
        </el-dropdown-item>
      </el-dropdown-menu>
    </template>
  </el-dropdown>
</template>

<style lang="scss" scoped>
.language-switcher {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 48px;
  padding: 0 8px;
  cursor: pointer;
  user-select: none;

  &-icon {
    width: 18px;
    height: 18px;
  }

  &-label {
    margin-left: 4px;
    font-size: 14px;
  }

  &-compact {
    height: auto;
    padding: 0;
  }
}
</style>