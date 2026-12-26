<script setup lang="ts">
import { useI18n } from "vue-i18n";

defineOptions({
  name: "Welcome"
});

const { t } = useI18n();
</script>

<template>
  <h1>{{ t("shell.welcome.title") }}</h1>
</template>