<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import type { AdminMetrics } from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { formatDate } from '@/utils/format-date'
import { ElMessage } from 'element-plus'

defineOptions({ name: 'MbMetrics' })

const metrics = ref<AdminMetrics | null>(null)
const loading = ref(false)
const { t, locale } = useI18n()
const apiErrorMessage = useApiErrorMessage()
const router = useRouter()

function openErrorLogs(): void {
  void router.push({
    name: 'MbLogs',
    query: {
      level: 'error',
      from: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    },
  })
}

function formatBool(value: boolean | null): string {
  if (value === true)
    return t('mbbrowser.common.yes')
  if (value === false)
    return t('mbbrowser.common.no')
  return t('mbbrowser.common.emDash')
}

function formatMs(value: number | null): string {
  if (value == null)
    return t('mbbrowser.common.emDash')
  if (value < 1000)
    return `${value} ms`
  return `${(value / 1000).toFixed(1)} s`
}

function formatDateValue(value: string | null | undefined): string {
  return formatDate(value, locale.value, t('mbbrowser.common.emDash'))
}

const rows = computed(() => {
  const m = metrics.value
  if (!m)
    return []
  return [
    { key: 'activeInstanceCount', label: t('mbbrowser.metrics.fields.activeInstanceCount'), value: m.activeInstanceCount },
    { key: 'staleHeartbeatCount', label: t('mbbrowser.metrics.fields.staleHeartbeatCount'), value: m.staleHeartbeatCount },
    { key: 'syncFailCount24h', label: t('mbbrowser.metrics.fields.syncFailCount24h'), value: m.syncFailCount24h },
    { key: 'errorCount24h', label: t('mbbrowser.metrics.fields.errorCount24h'), value: m.errorCount24h ?? 0 },
    { key: 'syncSessionP50', label: t('mbbrowser.metrics.fields.syncSessionP50'), value: formatMs(m.syncSessionDuration?.p50Ms ?? null) },
    { key: 'syncSessionP95', label: t('mbbrowser.metrics.fields.syncSessionP95'), value: formatMs(m.syncSessionDuration?.p95Ms ?? null) },
    { key: 'syncSessionCount', label: t('mbbrowser.metrics.fields.syncSessionCount'), value: m.syncSessionDuration?.count ?? 0 },
    { key: 'lastD1BackupAt', label: t('mbbrowser.metrics.fields.lastD1BackupAt'), value: formatDateValue(m.lastD1BackupAt) },
    { key: 'lastD1BackupOk', label: t('mbbrowser.metrics.fields.lastD1BackupOk'), value: formatBool(m.lastD1BackupOk) },
  ]
})

async function fetchMetrics() {
  loading.value = true
  try {
    const api = await getMbApi()
    metrics.value = await api.getAdminMetrics()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.metrics.loadFailed'))
  }
  finally {
    loading.value = false
  }
}

onMounted(() => {
  void fetchMetrics()
})
</script>

<template>
  <div class="p-4">
    <div class="mb-4 flex items-center justify-between">
      <div>
        <h2 class="text-lg font-semibold">
          {{ t('mbbrowser.metrics.title') }}
        </h2>
        <p class="text-sm text-gray-500">
          {{ t('mbbrowser.metrics.description') }}
        </p>
      </div>
      <div class="flex items-center gap-2">
        <el-button @click="openErrorLogs">
          {{ t('mbbrowser.metrics.viewErrorLogs') }}
        </el-button>
        <el-button :loading="loading" @click="fetchMetrics">
          {{ t('mbbrowser.common.refresh') }}
        </el-button>
      </div>
    </div>

    <el-table
      v-loading="loading"
      :data="rows"
      stripe
    >
      <el-table-column prop="label" :label="t('mbbrowser.metrics.table.metric')" min-width="240" />
      <el-table-column prop="value" :label="t('mbbrowser.metrics.table.value')" min-width="200" />
    </el-table>

    <div class="mt-8">
      <h3 class="mb-3 text-base font-semibold">
        {{ t('mbbrowser.metrics.topErrors.title') }}
      </h3>
      <el-table :data="metrics?.topErrorEvents24h ?? []" stripe>
        <el-table-column prop="event" :label="t('mbbrowser.metrics.topErrors.event')" min-width="260" />
        <el-table-column prop="count" :label="t('mbbrowser.metrics.topErrors.count')" width="140" />
      </el-table>
      <p v-if="metrics && (metrics.topErrorEvents24h ?? []).length === 0" class="mt-2 text-sm text-gray-500">
        {{ t('mbbrowser.metrics.topErrors.empty') }}
      </p>
    </div>
  </div>
</template>
