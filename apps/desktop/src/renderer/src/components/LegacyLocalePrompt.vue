---
name: LegacyLocalePrompt
description: 旧版本默认 zh 的一次性语言确认弹窗；必须在两项中选择其一。
---

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useDialogA11y } from '../composables/useDialogA11y'

const props = defineProps<{
  visible: boolean
}>()

const emit = defineEmits<{
  followSystem: []
  keepChinese: []
}>()

const { t } = useI18n()

const dialogRoot = ref<HTMLElement | null>(null)
const visibleRef = computed(() => props.visible)
// 必须显式选择，Esc / 点击遮罩都不关闭；close 传空实现即可。
useDialogA11y(visibleRef, dialogRoot, () => {})
</script>

<template>
  <Teleport to="body">
    <div v-if="visible" class="mb-overlay">
      <div
        ref="dialogRoot"
        class="mb-modal mb-modal--md"
        role="alertdialog"
        aria-modal="true"
        :aria-label="t('legacyLocale.title')"
        data-testid="legacy-locale-prompt"
      >
        <header class="mb-modal-head">
          <div class="mb-modal-head-main">
            <h2 class="mb-modal-title">
              {{ t('legacyLocale.title') }}
            </h2>
          </div>
        </header>

        <div class="mb-modal-body">
          <p class="mb-confirm-body">
            {{ t('legacyLocale.body') }}
          </p>
        </div>

        <footer class="mb-modal-foot justify-end">
          <button
            type="button"
            class="mb-btn"
            data-testid="legacy-locale-keep"
            @click="emit('keepChinese')"
          >
            {{ t('legacyLocale.keepChinese') }}
          </button>
          <button
            type="button"
            class="mb-btn mb-btn--primary"
            data-testid="legacy-locale-follow"
            @click="emit('followSystem')"
          >
            {{ t('legacyLocale.followSystem') }}
          </button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>