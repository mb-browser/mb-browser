<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Browser, BrowserCloneInput, BrowserPlatform } from '@mb-browser/shared'
import { BROWSER_PLATFORMS } from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { ElMessage } from 'element-plus'

const props = defineProps<{
  browserId: string
  browserName: string
  visible: boolean
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
  cloned: [browser: Browser]
}>()

const dialogVisible = computed({
  get: () => props.visible,
  set: value => emit('update:visible', value),
})

const { t } = useI18n()
const apiErrorMessage = useApiErrorMessage()
const cloning = ref(false)

const form = reactive({
  name: '',
  targetPlatform: 'darwin' as BrowserPlatform,
  copyConfig: true,
})

const platformOptions = computed(() =>
  BROWSER_PLATFORMS.map(platform => ({
    value: platform,
    label: t(`mbbrowser.browserClone.platforms.${platform}`),
  })),
)

function resetForm() {
  form.name = `${props.browserName} (clone)`
  form.targetPlatform = 'darwin'
  form.copyConfig = true
}

async function submitClone() {
  cloning.value = true
  try {
    const input: BrowserCloneInput = {
      targetPlatform: form.targetPlatform,
      copyConfig: form.copyConfig,
    }
    const trimmedName = form.name.trim()
    if (trimmedName)
      input.name = trimmedName

    const api = await getMbApi()
    const browser = await api.cloneBrowser(props.browserId, input)
    ElMessage.success(t('mbbrowser.browserClone.success'))
    emit('cloned', browser)
    dialogVisible.value = false
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.browserClone.failed'))
  }
  finally {
    cloning.value = false
  }
}

watch(
  () => props.visible,
  (open) => {
    if (open)
      resetForm()
  },
)
</script>

<template>
  <el-dialog
    v-model="dialogVisible"
    :title="t('mbbrowser.browserClone.title', { name: browserName })"
    width="520px"
    destroy-on-close
  >
    <p class="mb-4 text-sm text-gray-500">
      {{ t('mbbrowser.browserClone.description') }}
    </p>

    <el-form label-width="140px" @submit.prevent="submitClone">
      <el-form-item :label="t('mbbrowser.browserClone.fields.name')">
        <el-input v-model="form.name" :placeholder="t('mbbrowser.browserClone.fields.namePlaceholder')" />
      </el-form-item>

      <el-form-item :label="t('mbbrowser.browserClone.fields.targetPlatform')">
        <el-select v-model="form.targetPlatform" style="width: 100%">
          <el-option
            v-for="option in platformOptions"
            :key="option.value"
            :label="option.label"
            :value="option.value"
          />
        </el-select>
      </el-form-item>

      <el-form-item :label="t('mbbrowser.browserClone.fields.copyConfig')">
        <el-switch v-model="form.copyConfig" />
        <p class="mt-1 text-xs text-gray-500">
          {{ t('mbbrowser.browserClone.fields.copyConfigHint') }}
        </p>
      </el-form-item>
    </el-form>

    <template #footer>
      <el-button @click="dialogVisible = false">
        {{ t('mbbrowser.common.cancel') }}
      </el-button>
      <el-button type="primary" :loading="cloning" @click="submitClone">
        {{ t('mbbrowser.browserClone.submit') }}
      </el-button>
    </template>
  </el-dialog>
</template>
