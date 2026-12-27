<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  AdminAuditEntry,
  AdminAuditSource,
} from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { formatDate } from '@/utils/format-date'
import { ElMessage } from 'element-plus'

defineOptions({ name: 'MbAudit' })

const entries = ref<AdminAuditEntry[]>([])
const loading = ref(false)
const detailVisible = ref(false)
const detailEntry = ref<AdminAuditEntry | null>(null)
const sourceFilter = ref<'' | AdminAuditSource>('')
const actionFilter = ref('')
const browserIdFilter = ref('')
const { t, te, locale } = useI18n()
const apiErrorMessage = useApiErrorMessage()

const ACTIONS: string[] = [
  'create',
  'delete',
  'clone',
  'assign',
  'revoke',
  'transfer',
  'share',
  'unshare',
  'owner_user_deleted',
  'metadata_update',
  'browser_config_update',
  'browser_clone',
  'upload',
  'download',
  'sync_fail',
  'lock_acquire',
  'lock_release',
  'lock_steal',
  'lock_force_release',
  'conflict_overwrite',
  'materialize_fail',
  'takeover_requested',
  'takeover_approved',
  'takeover_declined',
  'force_takeover',
  'proxy_credentials_read',
]

const LIST_LIMIT = 200

const SOURCES: AdminAuditSource[] = ['access', 'metadata', 'config', 'sync']

function sourceLabel(source: AdminAuditSource): string {
  const key = `mbbrowser.audit.sources.${source}` as const
  return te(key) ? t(key) : source
}

function actionLabel(action: string): string {
  const key = `mbbrowser.audit.actions.${action}` as const
  return te(key) ? t(key) : action
}

/** 读取代理凭据时 Desktop 带的用途（ADR-021 修订）：测试读取单独标出，与启动区分。 */
function isProxyTestRead(entry: AdminAuditEntry): boolean {
  return entry.action === 'proxy_credentials_read'
    && entry.details?.purpose === 'test'
}

function formatDateValue(value: string | null | undefined): string {
  return formatDate(value, locale.value, t('mbbrowser.common.emDash'))
}

function actionTagType(action: string): 'success' | 'danger' | 'warning' | 'info' | 'primary' {
  if (action === 'create' || action === 'clone' || action === 'browser_clone'
    || action === 'upload' || action === 'download')
    return 'success'
  if (action === 'delete' || action === 'revoke' || action === 'owner_user_deleted'
    || action === 'sync_fail' || action === 'materialize_fail' || action === 'conflict_overwrite')
    return 'danger'
  if (action === 'transfer' || action === 'assign'
    || action.startsWith('takeover') || action === 'force_takeover')
    return 'warning'
  return 'info'
}

function ownerLabel(name: string | null): string {
  return name ?? t('mbbrowser.common.emDash')
}

function detailsText(entry: AdminAuditEntry): string {
  if (!entry.details)
    return t('mbbrowser.common.emDash')
  try {
    return JSON.stringify(entry.details)
  }
  catch {
    return t('mbbrowser.common.emDash')
  }
}

function detailsSummary(entry: AdminAuditEntry, max = 72): string {
  const text = detailsText(entry)
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

function openDetails(entry: AdminAuditEntry): void {
  detailEntry.value = entry
  detailVisible.value = true
}

async function copyDetails(): Promise<void> {
  if (!detailEntry.value)
    return
  try {
    await navigator.clipboard.writeText(JSON.stringify(detailEntry.value, null, 2))
    ElMessage.success(t('mbbrowser.audit.detailsCopied'))
  }
  catch {
    ElMessage.error(t('mbbrowser.audit.detailsCopyFailed'))
  }
}

async function fetchData(): Promise<void> {
  loading.value = true
  try {
    entries.value = await (await getMbApi()).listAdminAudit({
      source: sourceFilter.value || undefined,
      action: actionFilter.value || undefined,
      browserId: browserIdFilter.value.trim() || undefined,
      limit: LIST_LIMIT,
    })
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.audit.loadFailed'))
  }
  finally {
    loading.value = false
  }
}

onMounted(() => {
  void fetchData()
})
</script>

<template>
  <div class="p-4">
    <div class="mb-4">
      <h2 class="text-lg font-semibold">
        {{ t('mbbrowser.audit.title') }}
      </h2>
      <p class="text-sm text-gray-500">
        {{ t('mbbrowser.audit.description') }}
      </p>
    </div>

    <div class="mb-4 flex flex-wrap items-center gap-3">
      <el-select v-model="sourceFilter" clearable style="width: 180px" @change="fetchData">
        <el-option value="" :label="t('mbbrowser.audit.allSources')" />
        <el-option
          v-for="source in SOURCES"
          :key="source"
          :value="source"
          :label="sourceLabel(source)"
        />
      </el-select>
      <el-select v-model="actionFilter" clearable style="width: 180px" @change="fetchData">
        <el-option value="" :label="t('mbbrowser.audit.allActions')" />
        <el-option
          v-for="action in ACTIONS"
          :key="action"
          :value="action"
          :label="actionLabel(action)"
        />
      </el-select>
      <el-input
        v-model="browserIdFilter"
        clearable
        style="width: 300px"
        :placeholder="t('mbbrowser.audit.browserIdPlaceholder')"
        @keyup.enter="fetchData"
      />
      <el-button @click="fetchData">
        {{ t('mbbrowser.audit.refresh') }}
      </el-button>
    </div>

    <el-table v-loading="loading" :data="entries" stripe>
      <el-table-column :label="t('mbbrowser.audit.table.time')" width="200">
        <template #default="{ row }">
          {{ formatDateValue((row as AdminAuditEntry).createdAt) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.audit.source')" width="130">
        <template #default="{ row }">
          {{ sourceLabel((row as AdminAuditEntry).source) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.audit.table.action')" width="190">
        <template #default="{ row }">
          <el-tag size="small" :type="actionTagType((row as AdminAuditEntry).action)">
            {{ actionLabel((row as AdminAuditEntry).action) }}
          </el-tag>
          <el-tag
            v-if="isProxyTestRead(row as AdminAuditEntry)"
            size="small"
            type="info"
            class="ml-1"
            data-testid="admin-audit-proxy-test"
          >
            {{ t('mbbrowser.audit.proxyTestRead') }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.audit.table.actor')" min-width="140">
        <template #default="{ row }">
          {{ (row as AdminAuditEntry).actorUsername || (row as AdminAuditEntry).actorUserId }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.audit.table.target')" min-width="200">
        <template #default="{ row }">
          <template v-if="(row as AdminAuditEntry).source === 'access'">
            <span>{{ ownerLabel((row as AdminAuditEntry).fromUsername) }}</span>
            <span class="mx-1 text-gray-400">→</span>
            <span>{{ ownerLabel((row as AdminAuditEntry).toUsername) }}</span>
          </template>
          <span v-else class="text-gray-400">{{ t('mbbrowser.common.emDash') }}</span>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.audit.table.browser')" min-width="220">
        <template #default="{ row }">
          <span>{{ (row as AdminAuditEntry).browserName }}</span>
          <span v-if="(row as AdminAuditEntry).browserId" class="ml-1 font-mono text-xs text-gray-400">
            {{ (row as AdminAuditEntry).browserId?.slice(0, 8) }}
          </span>
          <el-tag v-else size="small" type="info" class="ml-1">
            {{ t('mbbrowser.audit.deletedBrowser') }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.audit.table.details')" min-width="260">
        <template #default="{ row }">
          <div class="flex items-center gap-2">
            <span class="min-w-0 truncate font-mono text-xs text-gray-500">
              {{ detailsSummary(row as AdminAuditEntry) }}
            </span>
            <el-button
              link
              type="primary"
              size="small"
              data-testid="admin-audit-details"
              @click="openDetails(row as AdminAuditEntry)"
            >
              {{ t('mbbrowser.audit.viewDetails') }}
            </el-button>
          </div>
        </template>
      </el-table-column>
      <template #empty>
        <span class="text-sm text-gray-400">{{ t('mbbrowser.audit.noEntries') }}</span>
      </template>
    </el-table>
    <p v-if="entries.length >= LIST_LIMIT" class="mt-2 text-xs text-gray-500" data-testid="list-truncated-hint">
      {{ t('mbbrowser.common.truncatedHint', { count: LIST_LIMIT }) }}
    </p>

    <el-drawer
      v-model="detailVisible"
      :title="t('mbbrowser.audit.detailsTitle')"
      size="520px"
      data-testid="admin-audit-drawer"
    >
      <div v-if="detailEntry" class="space-y-3">
        <dl class="grid grid-cols-[6rem_1fr] gap-x-3 gap-y-2 text-sm">
          <dt class="text-gray-500">
            {{ t('mbbrowser.audit.table.time') }}
          </dt>
          <dd>{{ formatDateValue(detailEntry.createdAt) }}</dd>
          <dt class="text-gray-500">
            {{ t('mbbrowser.audit.table.action') }}
          </dt>
          <dd>{{ actionLabel(detailEntry.action) }}</dd>
          <dt class="text-gray-500">
            {{ t('mbbrowser.audit.table.actor') }}
          </dt>
          <dd>{{ detailEntry.actorUsername || detailEntry.actorUserId || t('mbbrowser.common.emDash') }}</dd>
          <dt class="text-gray-500">
            {{ t('mbbrowser.audit.table.browser') }}
          </dt>
          <dd>{{ detailEntry.browserName }} <span class="font-mono text-xs">{{ detailEntry.browserId }}</span></dd>
        </dl>
        <div class="flex items-center justify-between">
          <span class="text-xs text-gray-500">{{ t('mbbrowser.audit.detailsHint') }}</span>
          <el-button size="small" data-testid="admin-audit-copy" @click="copyDetails">
            {{ t('mbbrowser.audit.copyDetails') }}
          </el-button>
        </div>
        <pre class="max-h-[60vh] overflow-auto rounded bg-gray-50 p-3 text-xs whitespace-pre-wrap">{{ JSON.stringify(detailEntry.details, null, 2) }}</pre>
      </div>
    </el-drawer>
  </div>
</template>
