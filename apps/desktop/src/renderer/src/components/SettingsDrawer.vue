<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import SettingsPanel from './SettingsPanel.vue'
import { useDialogA11y } from '../composables/useDialogA11y'

const open = defineModel<boolean>('open', { default: false })
const { t } = useI18n()

const panelRef = ref<HTMLElement | null>(null)

function close(): void {
  open.value = false
}

// 与其余弹窗共用同一套无障碍：打开聚焦首项（关闭键）、Tab 不逃出、Esc 关闭、关闭后焦点归还
// 抽屉是从头像下拉菜单里打开的，菜单项会随菜单关闭而隐藏，所以显式把焦点还给头像按钮
useDialogA11y(computed(() => open.value), panelRef, close, () =>
  document.querySelector<HTMLElement>('.mb-avatar-btn'))

watch(open, (isOpen) => {
  if (typeof document === 'undefined')
    return
  document.body.style.overflow = isOpen ? 'hidden' : ''
})
</script>

<template>
  <Teleport to="body">
    <div
      v-show="open"
      class="mb-drawer-root"
      role="dialog"
      aria-modal="true"
      :aria-label="t('nav.settings')"
    >
      <div
        class="mb-drawer-mask"
        @click="close"
      />
      <aside
        ref="panelRef"
        class="mb-drawer-panel"
        :class="{ 'mb-drawer-panel--open': open }"
      >
        <header class="mb-drawer-header">
          <h2 class="mb-drawer-title">
            {{ t('nav.settings') }}
          </h2>
          <button
            type="button"
            class="mb-icon-btn"
            :title="t('nav.close')"
            :aria-label="t('nav.close')"
            @click="close"
          >
            <span class="i-carbon-close size-4" aria-hidden="true" />
          </button>
        </header>
        <div class="mb-drawer-body">
          <SettingsPanel :open="open" />
        </div>
      </aside>
    </div>
  </Teleport>
</template>