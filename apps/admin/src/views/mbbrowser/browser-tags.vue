<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  BrowserTagDefinition,
  BrowserTagDefinitionInput,
  BrowserTagDefinitionUpdateInput,
} from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { ElMessage, ElMessageBox } from 'element-plus'

defineOptions({ name: 'MbBrowserTags' })

const tags = ref<BrowserTagDefinition[]>([])
const loading = ref(false)
const saving = ref(false)
const dialogVisible = ref(false)
const editingId = ref<string | null>(null)
const { t } = useI18n()
const apiErrorMessage = useApiErrorMessage()

const form = ref({
  slug: '',
  label: '',
  color: '',
  sortOrder: 0,
  isActive: true,
})

function resetForm() {
  editingId.value = null
  form.value = {
    slug: '',
    label: '',
    color: '',
    sortOrder: 0,
    isActive: true,
  }
}

async function fetchTags() {
  loading.value = true
  try {
    tags.value = await (await getMbApi()).listAdminBrowserTags()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.browserTags.loadFailed'))
  }
  finally {
    loading.value = false
  }
}

function openCreate() {
  resetForm()
  dialogVisible.value = true
}

function openEdit(row: BrowserTagDefinition) {
  editingId.value = row.id
  form.value = {
    slug: row.slug,
    label: row.label,
    color: row.color ?? '',
    sortOrder: row.sortOrder,
    isActive: row.isActive,
  }
  dialogVisible.value = true
}

async function saveTag() {
  saving.value = true
  try {
    const api = await getMbApi()
    const color = form.value.color.trim() || null

    if (editingId.value) {
      const payload: BrowserTagDefinitionUpdateInput = {
        label: form.value.label.trim(),
        color,
        sortOrder: form.value.sortOrder,
        isActive: form.value.isActive,
      }
      await api.updateAdminBrowserTag(editingId.value, payload)
      ElMessage.success(t('mbbrowser.browserTags.updated'))
    }
    else {
      const payload: BrowserTagDefinitionInput = {
        slug: form.value.slug.trim(),
        label: form.value.label.trim(),
        color,
        sortOrder: form.value.sortOrder,
        isActive: form.value.isActive,
      }
      await api.createAdminBrowserTag(payload)
      ElMessage.success(t('mbbrowser.browserTags.created'))
    }
    dialogVisible.value = false
    await fetchTags()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.saveFailed'))
  }
  finally {
    saving.value = false
  }
}

async function removeTag(row: BrowserTagDefinition) {
  try {
    await ElMessageBox.confirm(
      t('mbbrowser.browserTags.deleteConfirm', {
        label: row.label,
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
    await (await getMbApi()).deleteAdminBrowserTag(row.id)
    ElMessage.success(t('mbbrowser.browserTags.deactivated'))
    await fetchTags()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.deleteFailed'))
  }
}

onMounted(() => {
  void fetchTags()
})
</script>

<template>
  <div class="p-4">
    <div class="mb-4 flex items-center justify-between">
      <div>
        <h2 class="text-lg font-semibold">
          {{ t('mbbrowser.browserTags.title') }}
        </h2>
        <p class="text-sm text-gray-500">
          {{ t('mbbrowser.browserTags.description') }}
        </p>
      </div>
      <el-button type="primary" @click="openCreate">
        {{ t('mbbrowser.browserTags.addTag') }}
      </el-button>
    </div>

    <el-table v-loading="loading" :data="tags" border stripe>
      <el-table-column prop="slug" :label="t('mbbrowser.browserTags.table.slug')" min-width="120">
        <template #default="{ row }">
          <span class="font-mono text-xs">{{ row.slug }}</span>
        </template>
      </el-table-column>
      <el-table-column prop="label" :label="t('mbbrowser.browserTags.table.label')" min-width="140" />
      <el-table-column :label="t('mbbrowser.browserTags.table.color')" width="100">
        <template #default="{ row }">
          <span
            v-if="row.color"
            class="inline-block h-5 w-5 rounded border border-gray-300"
            :style="{ backgroundColor: row.color }"
            :title="row.color"
          />
          <span v-else class="text-xs text-gray-400">{{ t('mbbrowser.common.emDash') }}</span>
        </template>
      </el-table-column>
      <el-table-column prop="sortOrder" :label="t('mbbrowser.browserTags.table.sort')" width="80" />
      <el-table-column :label="t('mbbrowser.browserTags.table.browserCount')" width="100">
        <template #default="{ row }">
          {{ (row as BrowserTagDefinition).browserCount ?? 0 }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.browserTags.table.active')" width="90">
        <template #default="{ row }">
          <el-tag :type="row.isActive ? 'success' : 'info'" size="small">
            {{ row.isActive ? t('mbbrowser.common.yes') : t('mbbrowser.common.no') }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.common.actions')" width="160" fixed="right">
        <template #default="scope">
          <el-button link type="primary" @click="openEdit(scope.row as BrowserTagDefinition)">
            {{ t('mbbrowser.common.edit') }}
          </el-button>
          <el-button
            link
            type="danger"
            :disabled="!(scope.row as BrowserTagDefinition).isActive"
            @click="removeTag(scope.row as BrowserTagDefinition)"
          >
            {{ t('mbbrowser.common.delete') }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-dialog
      v-model="dialogVisible"
      :title="editingId ? t('mbbrowser.browserTags.dialog.editTitle') : t('mbbrowser.browserTags.dialog.addTitle')"
      width="480px"
    >
      <el-form label-width="100px">
        <el-form-item :label="t('mbbrowser.browserTags.dialog.slug')" required>
          <el-input
            v-model="form.slug"
            :disabled="!!editingId"
            :placeholder="t('mbbrowser.browserTags.dialog.slugPlaceholder')"
          />
          <p v-if="editingId" class="mt-1 text-xs text-gray-500">
            {{ t('mbbrowser.browserTags.dialog.slugImmutable') }}
          </p>
        </el-form-item>
        <el-form-item :label="t('mbbrowser.browserTags.dialog.label')" required>
          <el-input v-model="form.label" :placeholder="t('mbbrowser.browserTags.dialog.labelPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.browserTags.dialog.color')">
          <el-input v-model="form.color" :placeholder="t('mbbrowser.browserTags.dialog.colorPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.browserTags.dialog.sortOrder')">
          <el-input-number v-model="form.sortOrder" :min="0" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.browserTags.dialog.active')">
          <el-switch v-model="form.isActive" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">
          {{ t('mbbrowser.common.cancel') }}
        </el-button>
        <el-button type="primary" :loading="saving" @click="saveTag">
          {{ t('mbbrowser.common.save') }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>
