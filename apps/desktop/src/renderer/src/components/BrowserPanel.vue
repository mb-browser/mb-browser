<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import BrowserConfigPanel from './BrowserConfigPanel.vue'
import BrowserMetadataPanel from './BrowserMetadataPanel.vue'

defineProps<{
  browserId: string
  disabled?: boolean
}>()

const activeTab = ref<'config' | 'metadata'>('config')
const { t } = useI18n()
</script>

<template>
  <div class="space-y-3">
    <div class="mb-tabs" role="tablist">
      <button
        type="button"
        role="tab"
        class="mb-tab"
        :aria-selected="activeTab === 'config'"
        @click="activeTab = 'config'"
      >
        {{ t('browser.tabs.config') }}
      </button>
      <button
        type="button"
        role="tab"
        class="mb-tab"
        :aria-selected="activeTab === 'metadata'"
        @click="activeTab = 'metadata'"
      >
        {{ t('browser.tabs.metadata') }}
      </button>
    </div>

    <BrowserConfigPanel
      v-if="activeTab === 'config'"
      :browser-id="browserId"
      :disabled="disabled"
    />
    <BrowserMetadataPanel
      v-else
      :browser-id="browserId"
      :disabled="disabled"
    />
  </div>
</template>
