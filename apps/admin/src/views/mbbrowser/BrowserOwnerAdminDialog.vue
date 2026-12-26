<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AdminUserPublic, BrowserAccessAction, BrowserAccessAuditEntry } from '@mb-browser/shared'
import { ElMessage, ElMessageBox } from 'element-plus'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { formatDate } from '@/utils/format-date'

const props = defineProps<{
  visible: boolean
  browserId: string
  browserName: string
  ownerUserId: string | null
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
  saved: []
}>()

const { t, te, locale } = useI18n()
const apiErrorMessage = useApiErrorMessage()
const users = ref<AdminUserPublic[]>([])
const selected = ref<string>('__pool__')
const loading = ref(false)
const saving = ref(false)
const auditEntries = ref<BrowserAccessAuditEntry[]>([])
const auditLoading = ref(false)

function actionLabel(action: BrowserAccessAction): string {
  const key = `mbbrowser.audit.actions.${action}` as const
  return te(key) ? t(key) : action
}

function formatTime(iso: string): string {
  return formatDate(iso, locale.value, t('mbbrowser.common.emDash'))
}

const title = computed(() => t('mbbrowser.browsers.ownerDialog.title', { name: props.browserName }))

function close(): void {
  emit('update:visible', false)
}

async function loadUsers(): Promise<void> {
  loading.value = true
  try {
    users.value = await (await getMbApi()).listUsers()
  }
  catch {
    users.value = []
  }
  finally {
    loading.value = false
  }
}

async function loadAudit(): Promise<void> {
  auditLoading.value = true
  try {
    auditEntries.value = await (await getMbApi()).listBrowserAccessAudit(props.browserId, 10)
  }
  catch {
    auditEntries.value = []
  }
  finally {
    auditLoading.value = false
  }
}

watch(
  () => props.visible,
  (open) => {
    if (open) {
      selected.value = props.ownerUserId ?? '__pool__'
      void loadUsers()
      void loadAudit()
    }
  },
)

function ownerLabel(value: string): string {
  if (value === '__pool__')
    return t('mbbrowser.browsers.ownerDialog.pool')
  return users.value.find(user => user.id === value)?.username ?? value
}

async function save(): Promise<void> {
  const current = props.ownerUserId ?? '__pool__'
  if (selected.value === current) {
    close()
    return
  }
  // 改归属会让原 owner 立即失去访问（转移后对其为 404），提交前再确认一次
  try {
    await ElMessageBox.confirm(
      t('mbbrowser.browsers.ownerDialog.confirm', {
        name: props.browserName,
        from: ownerLabel(current),
        to: ownerLabel(selected.value),
      }),
      title.value,
      { type: 'warning' },
    )
  }
  catch {
    return
  }
  saving.value = true
  try {
    await (await getMbApi()).updateBrowserOwner(props.browserId, {
      ownerUserId: selected.value === '__pool__' ? null : selected.value,
    })
    ElMessage.success(t('mbbrowser.browsers.ownerDialog.saved'))
    emit('saved')
    close()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.saveFailed'))
  }
  finally {
    saving.value = false
  }
}
</script>

<template>
  <el-dialog
    :model-value="visible"
    :title="title"
    width="480px"
    @update:model-value="close"
  >
    <div v-loading="loading" class="space-y-3">
      <p class="text-sm text-gray-600">
        {{ t('mbbrowser.browsers.ownerDialog.hint') }}
      </p>
      <el-select v-model="selected" class="w-full" :placeholder="t('mbbrowser.browsers.ownerDialog.placeholder')">
        <el-option value="__pool__" :label="t('mbbrowser.browsers.ownerDialog.pool')" />
        <el-option
          v-for="user in users"
          :key="user.id"
          :value="user.id"
          :label="`${user.username}${user.nickname ? ` (${user.nickname})` : ''}`"
          :disabled="user.status !== 'active'"
        />
      </el-select>
      <p class="text-xs text-gray-500">
        {{ t('mbbrowser.browsers.ownerDialog.runningHint') }}
      </p>

      <div class="border-t border-gray-100 pt-3">
        <h4 class="mb-2 text-sm font-medium text-gray-700">
          {{ t('mbbrowser.browsers.ownerDialog.recentAudit') }}
        </h4>
        <div v-loading="auditLoading">
          <ul v-if="auditEntries.length" class="max-h-48 space-y-1 overflow-y-auto">
            <li
              v-for="entry in auditEntries"
              :key="entry.id"
              class="flex items-start justify-between gap-2 text-xs text-gray-600"
            >
              <span>
                <el-tag size="small" class="mr-1">{{ actionLabel(entry.action) }}</el-tag>
                {{ entry.actorUsername }}
                <span v-if="entry.fromUsername || entry.toUsername" class="text-gray-400">
                  · {{ entry.fromUsername ?? t('mbbrowser.common.emDash') }} → {{ entry.toUsername ?? t('mbbrowser.common.emDash') }}
                </span>
              </span>
              <span class="shrink-0 text-gray-400">{{ formatTime(entry.createdAt) }}</span>
            </li>
          </ul>
          <p v-else-if="!auditLoading" class="text-xs text-gray-400">
            {{ t('mbbrowser.browsers.ownerDialog.noAudit') }}
          </p>
        </div>
      </div>
    </div>
    <template #footer>
      <el-button @click="close">
        {{ t('mbbrowser.common.cancel') }}
      </el-button>
      <el-button type="primary" :loading="saving" @click="save">
        {{ t('mbbrowser.common.save') }}
      </el-button>
    </template>
  </el-dialog>
</template>
