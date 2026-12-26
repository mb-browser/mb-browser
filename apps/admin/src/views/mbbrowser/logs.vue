<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import type {
  AppLogArchiveItem,
  AppLogEntry,
  AppLogListQuery,
  ClientLogUpload,
  LogLevel,
} from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { formatDate } from '@/utils/format-date'
import { ElMessage } from 'element-plus'

defineOptions({ name: 'MbLogs' })

const { t, te, locale } = useI18n()
const apiErrorMessage = useApiErrorMessage()
const route = useRoute()
const router = useRouter()

interface LogFilters {
  level: LogLevel | ''
  event: string
  traceId: string
  userId: string
  browserId: string
  q: string
  from: string
  to: string
}

const items = ref<AppLogEntry[]>([])
const loading = ref(false)
const loadingMore = ref(false)
const nextCursor = ref<{ beforeTs: string, beforeId: string } | null>(null)

const archives = ref<AppLogArchiveItem[]>([])
const archivesLoading = ref(false)
const archiveRunning = ref(false)
const downloadingYm = ref<string | null>(null)

const clientLogs = ref<ClientLogUpload[]>([])
const clientLogsLoading = ref(false)
const downloadingClientLog = ref<string | null>(null)

/** UI 输入 —— 可能与当前列表使用的查询不一致 */
const draftFilters = reactive<LogFilters>({
  level: '',
  event: '',
  traceId: '',
  userId: '',
  browserId: '',
  q: '',
  from: '',
  to: '',
})

/** 最近一次应用的筛选条件 —— 供刷新 / 加载更多使用 */
const appliedFilters = reactive<LogFilters>({
  level: '',
  event: '',
  traceId: '',
  userId: '',
  browserId: '',
  q: '',
  from: '',
  to: '',
})

const filtersDirty = computed(() =>
  draftFilters.level !== appliedFilters.level
  || draftFilters.event.trim() !== appliedFilters.event.trim()
  || draftFilters.traceId.trim() !== appliedFilters.traceId.trim()
  || draftFilters.userId.trim() !== appliedFilters.userId.trim()
  || draftFilters.browserId.trim() !== appliedFilters.browserId.trim()
  || draftFilters.q.trim() !== appliedFilters.q.trim()
  || draftFilters.from !== appliedFilters.from
  || draftFilters.to !== appliedFilters.to,
)

/** 时间范围可能来自 URL（Metrics 深链），必须在界面上可见且可清除。 */
const timeRangeSummary = computed(() => {
  const from = draftFilters.from ? formatLogTime(draftFilters.from) : ''
  const to = draftFilters.to ? formatLogTime(draftFilters.to) : ''
  if (from && to)
    return t('mbbrowser.logs.filters.timeRangeBetween', { from, to })
  if (from)
    return t('mbbrowser.logs.filters.timeRangeFrom', { from })
  if (to)
    return t('mbbrowser.logs.filters.timeRangeTo', { to })
  return ''
})

function formatLogTime(value: string): string {
  return formatDate(value, locale.value, t('mbbrowser.common.emDash'))
}

function levelLabel(level: LogLevel | string): string {
  const key = `mbbrowser.logs.levels.${level}` as const
  return te(key) ? t(key) : level
}

const detailDialogVisible = ref(false)
const detailDialogJson = ref('')
const detailRow = ref<AppLogEntry | null>(null)

const timelineVisible = ref(false)
const timelineLoading = ref(false)
const timelineTraceId = ref('')
const timelineItems = ref<AppLogEntry[]>([])
const timelineTruncated = ref(false)
let logsRequestId = 0
let timelineRequestId = 0

function copyFilters(from: LogFilters, to: LogFilters) {
  to.level = from.level
  to.event = from.event.trim()
  to.traceId = from.traceId.trim()
  to.userId = from.userId.trim()
  to.browserId = from.browserId.trim()
  to.q = from.q.trim()
  to.from = from.from
  to.to = from.to
}

function buildQuery(
  filters: LogFilters,
  cursor?: { beforeTs: string, beforeId: string } | null,
): AppLogListQuery {
  const query: AppLogListQuery = { limit: 50 }
  if (filters.level)
    query.level = filters.level
  if (filters.event.trim())
    query.event = filters.event.trim()
  if (filters.traceId.trim())
    query.traceId = filters.traceId.trim()
  if (filters.userId.trim())
    query.userId = filters.userId.trim()
  if (filters.browserId.trim())
    query.browserId = filters.browserId.trim()
  if (filters.q.trim())
    query.q = filters.q.trim()
  if (filters.from)
    query.from = filters.from
  if (filters.to)
    query.to = filters.to
  if (cursor) {
    query.beforeTs = cursor.beforeTs
    query.beforeId = cursor.beforeId
  }
  return query
}

function formatBytes(size: number): string {
  if (size < 1024)
    return `${size} B`
  if (size < 1024 * 1024)
    return `${(size / 1024).toFixed(1)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

async function fetchLogs(opts?: { append?: boolean }) {
  const append = opts?.append === true
  if (append) {
    // 加载更多不得使用未应用的草稿筛选条件
    if (filtersDirty.value || !nextCursor.value)
      return
    loadingMore.value = true
  }
  else {
    loading.value = true
  }
  const requestId = ++logsRequestId
  try {
    const api = await getMbApi()
    const res = await api.listAdminLogs(
      buildQuery(appliedFilters, append ? nextCursor.value : null),
    )
    if (requestId !== logsRequestId)
      return
    items.value = append ? [...items.value, ...res.items] : res.items
    nextCursor.value = res.nextCursor
  }
  catch (e) {
    if (requestId === logsRequestId)
      ElMessage.error(apiErrorMessage(e, 'mbbrowser.logs.loadFailed'))
  }
  finally {
    if (requestId === logsRequestId) {
      loading.value = false
      loadingMore.value = false
    }
  }
}

async function fetchArchives() {
  archivesLoading.value = true
  try {
    const api = await getMbApi()
    const res = await api.listAdminLogArchives()
    archives.value = res.items
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.logs.archives.loadFailed'))
  }
  finally {
    archivesLoading.value = false
  }
}

async function fetchClientLogs() {
  clientLogsLoading.value = true
  try {
    const api = await getMbApi()
    const res = await api.listAdminClientLogs()
    clientLogs.value = res.items
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.logs.clientLogs.loadFailed'))
  }
  finally {
    clientLogsLoading.value = false
  }
}

async function downloadClientLog(row: ClientLogUpload) {
  downloadingClientLog.value = row.key
  try {
    const api = await getMbApi()
    const buf = await api.downloadAdminClientLog(row.key)
    const blob = new Blob([buf], { type: 'application/zip' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = row.key.slice(row.key.lastIndexOf('/') + 1) || 'diagnostics.zip'
    a.click()
    URL.revokeObjectURL(url)
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.logs.clientLogs.downloadFailed'))
  }
  finally {
    downloadingClientLog.value = null
  }
}

/** 把草稿应用为已生效条件，然后重置列表与游标 */
function applyFilters() {
  copyFilters(draftFilters, appliedFilters)
  nextCursor.value = null
  void fetchLogs()
}

function clearTimeRange(): void {
  draftFilters.from = ''
  draftFilters.to = ''
  appliedFilters.from = ''
  appliedFilters.to = ''
  nextCursor.value = null
  // 同步移除 URL 中的时间条件，刷新页面后不会再次生效。
  const query = { ...route.query }
  delete query.from
  delete query.to
  void router.replace({ query })
  // 只撤销时间条件，不把其他未应用的草稿筛选一起提交。
  void fetchLogs()
}

/** 使用当前已生效条件刷新（忽略未应用的草稿） */
function refreshLogs() {
  nextCursor.value = null
  void fetchLogs()
  void fetchArchives()
}

async function downloadArchive(row: AppLogArchiveItem) {
  downloadingYm.value = row.yyyyMm
  try {
    const api = await getMbApi()
    const buf = await api.downloadAdminLogArchive(row.yyyyMm)
    const blob = new Blob([buf], { type: 'application/gzip' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${row.yyyyMm}.jsonl.gz`
    a.click()
    URL.revokeObjectURL(url)
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.logs.archives.downloadFailed'))
  }
  finally {
    downloadingYm.value = null
  }
}

async function runArchive() {
  archiveRunning.value = true
  try {
    const api = await getMbApi()
    const res = await api.runAdminLogArchive()
    ElMessage.success(
      t('mbbrowser.logs.archives.runOk', { yyyyMm: res.yyyyMm, count: res.rowCount }),
    )
    await fetchArchives()
    await fetchLogs()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.logs.archives.runFailed'))
  }
  finally {
    archiveRunning.value = false
  }
}

function openDetail(row: AppLogEntry) {
  detailRow.value = row
  detailDialogJson.value = JSON.stringify({
    id: row.id,
    ts: row.ts,
    level: row.level,
    name: row.name,
    event: row.event,
    msg: row.msg,
    traceId: row.traceId,
    userId: row.userId,
    browserId: row.browserId,
    instanceId: row.instanceId,
    route: row.route,
    status: row.status,
    durationMs: row.durationMs,
    err: row.err,
    ctx: row.ctx ?? {},
  }, null, 2)
  detailDialogVisible.value = true
}

function shortTrace(traceId: string | null): string {
  if (!traceId)
    return '—'
  return traceId.length > 12 ? `${traceId.slice(0, 8)}…` : traceId
}

async function copyTrace(traceId: string | null) {
  if (!traceId)
    return
  try {
    await navigator.clipboard.writeText(traceId)
    ElMessage.success(t('mbbrowser.logs.traceCopied'))
  }
  catch {
    ElMessage.error(t('mbbrowser.logs.copyFailed'))
  }
}

/** 同一 traceId 的全部记录按时间正序，便于还原一次操作的时间线。 */
async function openTimeline(row: AppLogEntry) {
  if (!row.traceId)
    return
  const requestId = ++timelineRequestId
  timelineTraceId.value = row.traceId
  timelineItems.value = []
  timelineTruncated.value = false
  timelineVisible.value = true
  timelineLoading.value = true
  try {
    const api = await getMbApi()
    const res = await api.listAdminLogs({ traceId: row.traceId, limit: 200 })
    if (requestId !== timelineRequestId)
      return
    timelineItems.value = [...res.items].sort((a, b) => a.ts.localeCompare(b.ts))
    timelineTruncated.value = Boolean(res.nextCursor)
  }
  catch (e) {
    if (requestId === timelineRequestId)
      ElMessage.error(apiErrorMessage(e, 'mbbrowser.logs.timelineFailed'))
  }
  finally {
    if (requestId === timelineRequestId)
      timelineLoading.value = false
  }
}

function openTimelineFromDetail(): void {
  if (detailRow.value)
    void openTimeline(detailRow.value)
}

function queryText(key: string): string {
  const value = route.query[key]
  return typeof value === 'string' ? value : ''
}

/** Metrics 等页面可通过 URL query 直接带筛选条件。 */
function applyQueryFilters(): void {
  const level = queryText('level')
  if (level === 'debug' || level === 'info' || level === 'warn' || level === 'error')
    draftFilters.level = level
  draftFilters.event = queryText('event')
  draftFilters.traceId = queryText('traceId')
  draftFilters.userId = queryText('userId')
  draftFilters.browserId = queryText('browserId')
  draftFilters.q = queryText('q')
  draftFilters.from = queryText('from')
  draftFilters.to = queryText('to')
}

onMounted(() => {
  applyQueryFilters()
  copyFilters(draftFilters, appliedFilters)
  void fetchLogs()
  void fetchArchives()
  void fetchClientLogs()
})
</script>

<template>
  <div class="p-4">
    <div class="mb-4 flex items-center justify-between">
      <div>
        <h2 class="text-lg font-semibold">
          {{ t('mbbrowser.logs.title') }}
        </h2>
        <p class="text-sm text-gray-500">
          {{ t('mbbrowser.logs.description') }}
        </p>
      </div>
      <el-button :loading="loading || archivesLoading" @click="refreshLogs">
        {{ t('mbbrowser.common.refresh') }}
      </el-button>
    </div>

    <div class="mb-4 flex flex-wrap items-center gap-3">
      <el-select
        v-model="draftFilters.level"
        clearable
        class="w-36"
        :placeholder="t('mbbrowser.logs.filters.level')"
      >
        <el-option :label="t('mbbrowser.logs.filters.allLevels')" value="" />
        <el-option :label="t('mbbrowser.logs.levels.warn')" value="warn" />
        <el-option :label="t('mbbrowser.logs.levels.error')" value="error" />
        <el-option :label="t('mbbrowser.logs.levels.info')" value="info" />
      </el-select>
      <el-input
        v-model="draftFilters.event"
        clearable
        class="w-56"
        :placeholder="t('mbbrowser.logs.filters.event')"
      />
      <el-input
        v-model="draftFilters.traceId"
        clearable
        class="w-64"
        :placeholder="t('mbbrowser.logs.filters.traceId')"
      />
      <el-input
        v-model="draftFilters.userId"
        clearable
        class="w-48"
        :placeholder="t('mbbrowser.logs.filters.userId')"
      />
      <el-input
        v-model="draftFilters.browserId"
        clearable
        class="w-56"
        :placeholder="t('mbbrowser.logs.filters.browserId')"
      />
      <el-input
        v-model="draftFilters.q"
        clearable
        class="w-64"
        :placeholder="t('mbbrowser.logs.filters.q')"
        @keyup.enter="applyFilters"
      />
      <el-tag
        v-if="timeRangeSummary"
        closable
        type="info"
        data-testid="admin-logs-time-range"
        :title="t('mbbrowser.logs.filters.clearTimeRange')"
        @close="clearTimeRange"
      >
        {{ timeRangeSummary }}
      </el-tag>
      <el-button type="primary" :loading="loading" @click="applyFilters">
        {{ t('mbbrowser.logs.filters.apply') }}
      </el-button>
    </div>

    <el-table v-loading="loading" :data="items" stripe>
      <el-table-column :label="t('mbbrowser.logs.table.ts')" min-width="180">
        <template #default="{ row }">
          {{ formatLogTime((row as AppLogEntry).ts) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.logs.table.level')" width="110">
        <template #default="{ row }">
          <el-tag size="small" :title="(row as AppLogEntry).level">
            {{ levelLabel((row as AppLogEntry).level) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column prop="event" :label="t('mbbrowser.logs.table.event')" min-width="180" show-overflow-tooltip />
      <el-table-column prop="name" :label="t('mbbrowser.logs.table.name')" min-width="100" />
      <el-table-column prop="msg" :label="t('mbbrowser.logs.table.msg')" min-width="240" show-overflow-tooltip />
      <el-table-column :label="t('mbbrowser.logs.table.traceId')" width="130">
        <template #default="{ row }">
          <el-button link type="primary" @click="copyTrace((row as AppLogEntry).traceId)">
            {{ shortTrace((row as AppLogEntry).traceId) }}
          </el-button>
        </template>
      </el-table-column>
      <el-table-column
        prop="userId"
        :label="t('mbbrowser.logs.table.userId')"
        min-width="120"
        :formatter="(_row, _col, cell) => cell || t('mbbrowser.common.emDash')"
      />
      <el-table-column
        prop="browserId"
        :label="t('mbbrowser.logs.table.browserId')"
        min-width="140"
        :formatter="(_row, _col, cell) => cell || t('mbbrowser.common.emDash')"
      />
      <el-table-column :label="t('mbbrowser.logs.table.details')" width="100">
        <template #default="{ row }">
          <el-button link type="primary" @click="openDetail(row as AppLogEntry)">
            {{ t('mbbrowser.logs.viewDetail') }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>

    <div class="mt-4 flex justify-center">
      <el-button
        :disabled="!nextCursor || filtersDirty"
        :loading="loadingMore"
        @click="fetchLogs({ append: true })"
      >
        {{ t('mbbrowser.logs.loadMore') }}
      </el-button>
    </div>

    <div class="mt-10 mb-4 flex items-center justify-between">
      <div>
        <h3 class="text-base font-semibold">
          {{ t('mbbrowser.logs.archives.title') }}
        </h3>
        <p class="text-sm text-gray-500">
          {{ t('mbbrowser.logs.archives.description') }}
        </p>
      </div>
      <el-button :loading="archiveRunning" @click="runArchive">
        {{ t('mbbrowser.logs.archives.run') }}
      </el-button>
    </div>

    <el-table v-loading="archivesLoading" :data="archives" stripe>
      <el-table-column prop="yyyyMm" :label="t('mbbrowser.logs.archives.month')" width="120" />
      <el-table-column prop="key" :label="t('mbbrowser.logs.archives.key')" min-width="240" show-overflow-tooltip />
      <el-table-column :label="t('mbbrowser.logs.archives.size')" width="120">
        <template #default="{ row }">
          {{ formatBytes((row as AppLogArchiveItem).size) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.logs.archives.actions')" width="120">
        <template #default="{ row }">
          <el-button
            link
            type="primary"
            :loading="downloadingYm === (row as AppLogArchiveItem).yyyyMm"
            @click="downloadArchive(row as AppLogArchiveItem)"
          >
            {{ t('mbbrowser.logs.archives.download') }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>

    <div class="mt-10 mb-4 flex items-center justify-between">
      <div>
        <h3 class="text-base font-semibold">
          {{ t('mbbrowser.logs.clientLogs.title') }}
        </h3>
        <p class="text-sm text-gray-500">
          {{ t('mbbrowser.logs.clientLogs.description') }}
        </p>
      </div>
      <el-button :loading="clientLogsLoading" @click="fetchClientLogs">
        {{ t('mbbrowser.common.refresh') }}
      </el-button>
    </div>

    <el-table v-loading="clientLogsLoading" :data="clientLogs" stripe>
      <el-table-column :label="t('mbbrowser.logs.clientLogs.uploadedAt')" min-width="180">
        <template #default="{ row }">
          {{ formatLogTime((row as ClientLogUpload).uploadedAt) }}
        </template>
      </el-table-column>
      <el-table-column prop="reason" :label="t('mbbrowser.logs.clientLogs.reason')" width="120" />
      <el-table-column prop="userId" :label="t('mbbrowser.logs.clientLogs.userId')" min-width="140" show-overflow-tooltip />
      <el-table-column prop="machineId" :label="t('mbbrowser.logs.clientLogs.machineId')" min-width="140" show-overflow-tooltip />
      <el-table-column prop="appVersion" :label="t('mbbrowser.logs.clientLogs.appVersion')" width="120" />
      <el-table-column :label="t('mbbrowser.logs.clientLogs.size')" width="110">
        <template #default="{ row }">
          {{ formatBytes((row as ClientLogUpload).size) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.logs.clientLogs.actions')" width="120">
        <template #default="{ row }">
          <el-button
            link
            type="primary"
            :loading="downloadingClientLog === (row as ClientLogUpload).key"
            @click="downloadClientLog(row as ClientLogUpload)"
          >
            {{ t('mbbrowser.logs.clientLogs.download') }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>
    <p v-if="clientLogs.length === 0 && !clientLogsLoading" class="mt-2 text-sm text-gray-500">
      {{ t('mbbrowser.logs.clientLogs.empty') }}
    </p>

    <el-dialog
      v-model="detailDialogVisible"
      :title="t('mbbrowser.logs.detailTitle')"
      width="720px"
    >
      <div v-if="detailRow?.traceId" class="mb-3">
        <el-button type="primary" plain size="small" @click="openTimelineFromDetail">
          {{ t('mbbrowser.logs.timelineOpen') }}
        </el-button>
      </div>
      <pre class="max-h-96 overflow-auto whitespace-pre-wrap text-xs">{{ detailDialogJson }}</pre>
    </el-dialog>

    <el-dialog
      v-model="timelineVisible"
      :title="t('mbbrowser.logs.timelineTitle', { trace: shortTrace(timelineTraceId) })"
      width="760px"
    >
      <div v-loading="timelineLoading" class="max-h-[32rem] overflow-auto pr-2">
        <el-timeline v-if="timelineItems.length > 0">
          <el-timeline-item
            v-for="item in timelineItems"
            :key="item.id"
            :timestamp="formatLogTime(item.ts)"
            placement="top"
          >
            <div class="text-sm">
              <span class="font-medium">{{ item.event || item.name }}</span>
              <span class="text-gray-500"> [{{ levelLabel(item.level) }}] {{ item.msg }}</span>
            </div>
            <div v-if="item.route || item.status != null || item.durationMs != null" class="mt-1 text-xs text-gray-500">
              <span v-if="item.route">{{ item.route }}</span>
              <span v-if="item.status != null"> · {{ t('mbbrowser.logs.timelineStatus') }}={{ item.status }}</span>
              <span v-if="item.durationMs != null"> · {{ t('mbbrowser.logs.timelineDuration', { value: item.durationMs }) }}</span>
            </div>
          </el-timeline-item>
        </el-timeline>
        <p v-else-if="!timelineLoading" class="text-sm text-gray-500">
          {{ t('mbbrowser.logs.timelineEmpty') }}
        </p>
        <p v-if="timelineTruncated && !timelineLoading" class="mt-2 text-xs text-amber-600">
          {{ t('mbbrowser.logs.timelineTruncated') }}
        </p>
      </div>
    </el-dialog>
  </div>
</template>
