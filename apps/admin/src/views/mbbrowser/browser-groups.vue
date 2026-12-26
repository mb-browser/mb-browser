<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  BrowserGroup,
  BrowserGroupInput,
  BrowserGroupUpdateInput,
} from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { formatDate } from '@/utils/format-date'
import { ElMessage, ElMessageBox } from 'element-plus'

defineOptions({ name: 'MbBrowserGroups' })

const groups = ref<BrowserGroup[]>([])
const loading = ref(false)
const saving = ref(false)
const dialogVisible = ref(false)
const editingId = ref<string | null>(null)
const { t, locale } = useI18n()
const apiErrorMessage = useApiErrorMessage()

function formatDateValue(value: string | null | undefined): string {
  return formatDate(value, locale.value, t('mbbrowser.common.emDash'))
}

const form = ref({
  name: '',
  description: '',
  sortOrder: 0,
})

function resetForm() {
  editingId.value = null
  form.value = {
    name: '',
    description: '',
    sortOrder: 0,
  }
}

async function fetchGroups() {
  loading.value = true
  try {
    groups.value = await (await getMbApi()).listAdminBrowserGroups()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.browserGroups.loadFailed'))
  }
  finally {
    loading.value = false
  }
}

function openCreate() {
  resetForm()
  dialogVisible.value = true
}

function openEdit(row: BrowserGroup) {
  editingId.value = row.id
  form.value = {
    name: row.name,
    description: row.description ?? '',
    sortOrder: row.sortOrder,
  }
  dialogVisible.value = true
}

async function saveGroup() {
  saving.value = true
  try {
    const api = await getMbApi()
    const description = form.value.description.trim() || null

    if (editingId.value) {
      const payload: BrowserGroupUpdateInput = {
        name: form.value.name.trim(),
        description,
        sortOrder: form.value.sortOrder,
      }
      await api.updateAdminBrowserGroup(editingId.value, payload)
      ElMessage.success(t('mbbrowser.browserGroups.updated'))
    }
    else {
      const payload: BrowserGroupInput = {
        name: form.value.name.trim(),
        description,
        sortOrder: form.value.sortOrder,
      }
      await api.createAdminBrowserGroup(payload)
      ElMessage.success(t('mbbrowser.browserGroups.created'))
    }
    dialogVisible.value = false
    await fetchGroups()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.saveFailed'))
  }
  finally {
    saving.value = false
  }
}

async function removeGroup(row: BrowserGroup) {
  try {
    await ElMessageBox.confirm(
      t('mbbrowser.browserGroups.deleteConfirm', {
        name: row.name,
        count: row.browserCount ?? 0,
      }),
      t('mbbrowser.common.confirm'),
      { type: 'warning' },
    )
  }
  catch {
    // 已取消
    return
  }
  // 确认与 API 调用分开，API 失败要有错误提示
  try {
    await (await getMbApi()).deleteAdminBrowserGroup(row.id)
    ElMessage.success(t('mbbrowser.browserGroups.deleted'))
    await fetchGroups()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.deleteFailed'))
  }
}

onMounted(() => {
  void fetchGroups()
})
</script>

<template>
  <div class="p-4">
    <div class="mb-4 flex items-center justify-between">
      <div>
        <h2 class="text-lg font-semibold">
          {{ t('mbbrowser.browserGroups.title') }}
        </h2>
        <p class="text-sm text-gray-500">
          {{ t('mbbrowser.browserGroups.description') }}
        </p>
      </div>
      <el-button type="primary" @click="openCreate">
        {{ t('mbbrowser.browserGroups.addGroup') }}
      </el-button>
    </div>

    <el-table v-loading="loading" :data="groups" border stripe>
      <el-table-column prop="name" :label="t('mbbrowser.browserGroups.table.name')" min-width="160" />
      <el-table-column :label="t('mbbrowser.browserGroups.table.description')" min-width="200">
        <template #default="{ row }">
          <span class="text-sm text-gray-600">
            {{ (row as BrowserGroup).description?.trim() || t('mbbrowser.common.emDash') }}
          </span>
        </template>
      </el-table-column>
      <el-table-column prop="sortOrder" :label="t('mbbrowser.browserGroups.table.sort')" width="80" />
      <el-table-column :label="t('mbbrowser.browserGroups.table.browserCount')" width="100">
        <template #default="{ row }">
          {{ (row as BrowserGroup).browserCount ?? 0 }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.browserGroups.table.updated')" min-width="180">
        <template #default="{ row }">
          {{ formatDateValue((row as BrowserGroup).updatedAt) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.common.actions')" width="160" fixed="right">
        <template #default="scope">
          <el-button link type="primary" @click="openEdit(scope.row as BrowserGroup)">
            {{ t('mbbrowser.common.edit') }}
          </el-button>
          <el-button link type="danger" @click="removeGroup(scope.row as BrowserGroup)">
            {{ t('mbbrowser.common.delete') }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-dialog
      v-model="dialogVisible"
      :title="editingId ? t('mbbrowser.browserGroups.dialog.editTitle') : t('mbbrowser.browserGroups.dialog.addTitle')"
      width="480px"
    >
      <el-form label-width="100px">
        <el-form-item :label="t('mbbrowser.browserGroups.dialog.name')" required>
          <el-input v-model="form.name" :placeholder="t('mbbrowser.browserGroups.dialog.namePlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.browserGroups.dialog.description')">
          <el-input
            v-model="form.description"
            type="textarea"
            :rows="3"
            :placeholder="t('mbbrowser.browserGroups.dialog.descriptionPlaceholder')"
          />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.browserGroups.dialog.sortOrder')">
          <el-input-number v-model="form.sortOrder" :min="0" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">
          {{ t('mbbrowser.common.cancel') }}
        </el-button>
        <el-button type="primary" :loading="saving" @click="saveGroup">
          {{ t('mbbrowser.common.save') }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>
