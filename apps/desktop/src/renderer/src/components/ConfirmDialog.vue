---
name: ConfirmDialog
description: 危险动作确认弹窗；说明后果后再执行。
---

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useDialogA11y } from '../composables/useDialogA11y'

const props = defineProps<{
  visible: boolean
  title: string
  body: string
  confirmLabel: string
  /** 取消键文案；默认「关闭」（common.dismiss），语义不符时由调用方传入（如「取消」） */
  cancelLabel?: string
  danger?: boolean
  /** 可选的第二个动作（非危险样式），例如「重试」。 */
  secondaryLabel?: string
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
  confirm: []
  secondary: []
}>()

const { t } = useI18n()

const dialogRoot = ref<HTMLElement | null>(null)
const visibleRef = computed(() => props.visible)

function close(): void {
  emit('update:visible', false)
}

useDialogA11y(visibleRef, dialogRoot, close)

function confirm(): void {
  emit('confirm')
  emit('update:visible', false)
}

function secondary(): void {
  emit('secondary')
  emit('update:visible', false)
}

/**
 * 一个弹窗只留一个实心按钮：有「第二个动作」时它就是推荐动作（实心主色，排在最右），
 * 危险动作降级成描边红，避免两个实心按钮并排、让人看不出该点哪个。
 */
const actionClass = computed(() => {
  if (!props.danger)
    return props.secondaryLabel ? 'mb-btn' : 'mb-btn--primary'
  return props.secondaryLabel ? 'mb-btn--danger' : 'mb-btn--danger-solid'
})
</script>

<template>
  <Teleport to="body">
    <div v-if="visible" class="mb-overlay" @click.self="close">
      <div
        ref="dialogRoot"
        class="mb-modal mb-modal--md"
        role="alertdialog"
        aria-modal="true"
        :aria-label="title"
        data-testid="confirm-dialog"
      >
        <header class="mb-modal-head">
          <div class="mb-modal-head-main">
            <h2 class="mb-modal-title">
              {{ title }}
            </h2>
          </div>
          <button
            type="button"
            class="mb-icon-btn mb-icon-btn--sm"
            :aria-label="t('common.dismiss')"
            :title="t('common.dismiss')"
            @click="close"
          >
            <i class="i-carbon-close" aria-hidden="true" />
          </button>
        </header>

        <div class="mb-modal-body">
          <p class="mb-confirm-body">
            {{ body }}
          </p>
        </div>

        <footer class="mb-modal-foot justify-end">
          <button
            type="button"
            class="mb-btn"
            data-testid="confirm-dialog-cancel"
            @click="close"
          >
            {{ cancelLabel ?? t('common.dismiss') }}
          </button>
          <button
            type="button"
            class="mb-btn"
            :class="actionClass"
            data-testid="confirm-dialog-action"
            @click="confirm"
          >
            {{ confirmLabel }}
          </button>
          <button
            v-if="secondaryLabel"
            type="button"
            class="mb-btn mb-btn--primary"
            data-testid="confirm-dialog-secondary"
            @click="secondary"
          >
            {{ secondaryLabel }}
          </button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>