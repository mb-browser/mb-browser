---
name: ActionErrorNotice
description: 操作失败的统一错误条：原因、可选重试、trace 复制与支持包导出。
---

<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'

const props = defineProps<{
  message: string
  traceId?: string | null
  code?: string | null
  canRetry?: boolean
}>()

const emit = defineEmits<{
  retry: []
  dismiss: []
}>()

const { t } = useI18n()
const copied = ref(false)

async function copyTrace(): Promise<void> {
  if (!props.traceId)
    return
  try {
    await navigator.clipboard.writeText(props.traceId)
    copied.value = true
    window.setTimeout(() => {
      copied.value = false
    }, 2_000)
  }
  catch {
    // 剪贴板不可用时保留按钮，用户可再次尝试。
  }
}

async function exportSupportPack(): Promise<void> {
  try {
    await window.mbBrowser?.exportSupportPack()
  }
  catch {
    // 导出失败由 main 日志记录；错误条本身不阻塞。
  }
}
</script>

<template>
  <div class="mb-alert mb-alert--danger mb-3" role="alert" data-testid="action-error">
    <div class="flex items-start justify-between gap-3">
      <p class="min-w-0 flex-1 text-sm">
        {{ message }}
      </p>
      <button
        type="button"
        class="mb-btn mb-btn--sm shrink-0"
        :aria-label="t('common.dismiss')"
        :title="t('common.dismiss')"
        @click="emit('dismiss')"
      >
        {{ t('common.dismiss') }}
      </button>
    </div>
    <div class="mt-2 flex flex-wrap items-center gap-2">
      <button
        v-if="canRetry"
        type="button"
        class="mb-btn mb-btn--sm mb-btn--primary"
        data-testid="action-error-retry"
        @click="emit('retry')"
      >
        {{ t('common.retry') }}
      </button>
      <button
        v-if="traceId"
        type="button"
        class="mb-btn mb-btn--sm"
        data-testid="action-error-copy-trace"
        @click="copyTrace"
      >
        {{ copied ? t('common.traceCopied') : t('common.copyTrace') }}
      </button>
      <button
        type="button"
        class="mb-btn mb-btn--sm"
        data-testid="action-error-support-pack"
        @click="exportSupportPack"
      >
        {{ t('common.exportSupportPack') }}
      </button>
      <slot />
      <span v-if="code" class="font-mono text-[11px] text-panel-muted">{{ code }}</span>
    </div>
  </div>
</template>