<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { BrowserSnapshot } from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { formatDate } from '@/utils/format-date'
import { ElMessage, ElMessageBox } from 'element-plus'

const props = defineProps<{
  browserId: string
  browserName: string
  visible: boolean
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
}>()

const dialogVisible = computed({
  get: () => props.visible,
  set: value => emit('update:visible', value),
})

const loading = ref(false)
const creating = ref(false)
const restoringId = ref<string | null>(null)
const deletingId = ref<string | null>(null)
const snapshots = ref<BrowserSnapshot[]>([])
const { t, locale } = useI18n()
const apiErrorMessage = useApiErrorMessage()

function formatTime(iso: string): string {
  return formatDate(iso, locale.value, t('mbbrowser.common.emDash'))
}

function formatSize(bytes: number | null): string {
  if (bytes == null)
    return t('mbbrowser.common.emDash')
  if (bytes < 1024 * 1024)
    return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

async function loadSnapshots() {
  loading.value = true
  try {
    const api = await getMbApi()
    snapshots.value = await api.listAdminBrowserSnapshots(props.browserId)
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.browserSnapshots.loadFailed'))
  }
  finally {
    loading.value = false
  }
}

async function createSnapshot() {
  creating.value = true
  try {
    const api = await getMbApi()
    const snapshot = await api.createAdminBrowserSnapshot(props.browserId)
    snapshots.value = [snapshot, ...snapshots.value]
    ElMessage.success(t('mbbrowser.browserSnapshots.created'))
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.browserSnapshots.createFailed'))
  }
  finally {
    creating.value = false
  }
}

async function restoreSnapshot(snapshotId: string) {
  try {
    await ElMessageBox.confirm(
      t('mbbrowser.browserSnapshots.restoreConfirm'),
      t('mbbrowser.common.confirm'),
      { type: 'warning' },
    )
    restoringId.value = snapshotId
    const api = await getMbApi()
    await api.restoreAdminBrowserSnapshot(props.browserId, snapshotId)
    ElMessage.success(t('mbbrowser.browserSnapshots.restored'))
  }
  catch (e) {
    if (e !== 'cancel' && e !== 'close')
      ElMessage.error(apiErrorMessage(e, 'mbbrowser.browserSnapshots.restoreFailed'))
  }
  finally {
    restoringId.value = null
  }
}

async function deleteSnapshot(snapshotId: string) {
  try {
    await ElMessageBox.confirm(
      t('mbbrowser.browserSnapshots.deleteConfirm'),
      t('mbbrowser.common.confirm'),
      { type: 'warning' },
    )
    deletingId.value = snapshotId
    const api = await getMbApi()
    await api.deleteAdminBrowserSnapshot(props.browserId, snapshotId)
    snapshots.value = snapshots.value.filter(s => s.id !== snapshotId)
    ElMessage.success(t('mbbrowser.browserSnapshots.deleted'))
  }
  catch (e) {
    if (e !== 'cancel' && e !== 'close')
      ElMessage.error(apiErrorMessage(e, 'mbbrowser.browserSnapshots.deleteFailed'))
  }
  finally {
    deletingId.value = null
  }
}

watch(
  () => props.visible,
  (open) => {
    if (open)
      void loadSnapshots()
  },
)
</script>

<template>
  <el-dialog
    v-model="dialogVisible"
    :title="t('mbbrowser.browserSnapshots.title', { name: browserName })"
    width="720px"
  >
    <p class="mb-4 text-sm text-gray-500">
      {{ t('mbbrowser.browserSnapshots.description') }}
    </p>

    <div class="mb-4 flex items-center gap-2">
      <el-button type="primary" :loading="creating" @click="createSnapshot">
        {{ t('mbbrowser.browserSnapshots.createManual') }}
      </el-button>
      <el-button @click="loadSnapshots">
        {{ t('mbbrowser.common.refresh') }}
      </el-button>
    </div>

    <el-table v-loading="loading" :data="snapshots" stripe max-height="420">
      <el-table-column :label="t('mbbrowser.browserSnapshots.table.created')" min-width="180">
        <template #default="{ row }">
          {{ formatTime((row as BrowserSnapshot).createdAt) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.browserSnapshots.table.size')" width="100">
        <template #default="{ row }">
          {{ formatSize((row as BrowserSnapshot).sizeBytes) }}
        </template>
      </el-table-column>
      <el-table-column prop="id" :label="t('mbbrowser.browserSnapshots.table.id')" min-width="260">
        <template #default="{ row }">
          <span class="font-mono text-xs">{{ (row as BrowserSnapshot).id }}</span>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.common.actions')" width="180" fixed="right">
        <template #default="{ row }">
          <el-button
            link
            type="primary"
            :loading="restoringId === (row as BrowserSnapshot).id"
            @click="restoreSnapshot((row as BrowserSnapshot).id)"
          >
            {{ t('mbbrowser.browserSnapshots.restore') }}
          </el-button>
          <el-button
            link
            type="danger"
            :loading="deletingId === (row as BrowserSnapshot).id"
            @click="deleteSnapshot((row as BrowserSnapshot).id)"
          >
            {{ t('mbbrowser.common.delete') }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>

    <p v-if="!loading && snapshots.length === 0" class="mt-3 text-sm text-gray-500">
      {{ t('mbbrowser.browserSnapshots.empty') }}
    </p>
  </el-dialog>
</template>
