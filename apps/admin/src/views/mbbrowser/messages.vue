<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AdminMessage, AdminMessageKind, AdminMessageStatus } from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { formatDate } from '@/utils/format-date'
import { ElMessage } from 'element-plus'

defineOptions({ name: 'MbMessages' })

const messages = ref<AdminMessage[]>([])
/** 服务端不返回总数；取满即视为可能被截断。 */
const LIST_LIMIT = 100
const truncated = computed(() => messages.value.length >= LIST_LIMIT)
const loading = ref(false)
const statusFilter = ref<'' | AdminMessageStatus>('open')
const searchQuery = ref('')

const filteredMessages = computed(() => {
  const query = searchQuery.value.trim().toLowerCase()
  if (!query)
    return messages.value
  return messages.value.filter(message =>
    message.fromUsername.toLowerCase().includes(query)
    || message.browserName.toLowerCase().includes(query)
    || (message.browserId?.toLowerCase().includes(query) ?? false)
    || message.body.toLowerCase().includes(query)
    || (message.replyBody?.toLowerCase().includes(query) ?? false),
  )
})

const statusCounts = computed(() => {
  const counts = { open: 0, read: 0, resolved: 0 }
  for (const message of messages.value)
    counts[message.status]++
  return counts
})
const updatingId = ref<string | null>(null)
const replyVisible = ref(false)
const replyTarget = ref<AdminMessage | null>(null)
const replyBody = ref('')
const replying = ref(false)
const { t, te, locale } = useI18n()
const apiErrorMessage = useApiErrorMessage()
let timer: ReturnType<typeof setInterval> | undefined

function kindLabel(kind: AdminMessageKind): string {
  const key = `mbbrowser.messages.kind.${kind}` as const
  return te(key) ? t(key) : kind
}

function statusLabel(status: AdminMessageStatus): string {
  const key = `mbbrowser.messages.${status}` as const
  return te(key) ? t(key) : status
}

function formatDateValue(value: string | null | undefined): string {
  return formatDate(value, locale.value, t('mbbrowser.common.emDash'))
}

function statusTagType(status: AdminMessageStatus): 'warning' | 'info' | 'success' {
  if (status === 'open')
    return 'warning'
  if (status === 'resolved')
    return 'success'
  return 'info'
}

async function fetchData(): Promise<void> {
  loading.value = true
  try {
    messages.value = await (await getMbApi()).listAdminMessages(statusFilter.value || undefined, LIST_LIMIT)
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.messages.loadFailed'))
  }
  finally {
    loading.value = false
  }
}

async function updateStatus(message: AdminMessage, status: 'read' | 'resolved'): Promise<void> {
  updatingId.value = message.id
  try {
    await (await getMbApi()).updateAdminMessage(message.id, { status })
    ElMessage.success(t('mbbrowser.messages.updated'))
    await fetchData()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.saveFailed'))
  }
  finally {
    updatingId.value = null
  }
}

function openReply(message: AdminMessage): void {
  replyTarget.value = message
  replyBody.value = message.replyBody ?? ''
  replyVisible.value = true
}

async function submitReply(): Promise<void> {
  const target = replyTarget.value
  const body = replyBody.value.trim()
  if (!target || !body || replying.value)
    return
  replying.value = true
  try {
    await (await getMbApi()).replyAdminMessage(target.id, { body })
    ElMessage.success(t('mbbrowser.messages.replySuccess'))
    replyVisible.value = false
    replyTarget.value = null
    replyBody.value = ''
    await fetchData()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.saveFailed'))
  }
  finally {
    replying.value = false
  }
}

onMounted(() => {
  void fetchData()
  // ADR-018 §6：列表加载 + 定时刷新，不引入 WebSocket。
  timer = setInterval(() => void fetchData(), 60_000)
})

onUnmounted(() => {
  if (timer)
    clearInterval(timer)
})
</script>

<template>
  <div class="p-4">
    <div class="mb-4">
      <h2 class="text-lg font-semibold">
        {{ t('mbbrowser.messages.title') }}
      </h2>
      <p class="text-sm text-gray-500">
        {{ t('mbbrowser.messages.description') }}
      </p>
    </div>

    <div class="mb-4 flex flex-wrap items-center gap-3">
      <el-select v-model="statusFilter" style="width: 160px" @change="fetchData">
        <el-option value="" :label="t('mbbrowser.messages.all')" />
        <el-option value="open" :label="t('mbbrowser.messages.open')" />
        <el-option value="read" :label="t('mbbrowser.messages.read')" />
        <el-option value="resolved" :label="t('mbbrowser.messages.resolved')" />
      </el-select>
      <el-input
        v-model="searchQuery"
        clearable
        :placeholder="t('mbbrowser.messages.searchPlaceholder')"
        style="width: 260px"
        data-testid="admin-message-search"
      />
      <el-button @click="fetchData">
        {{ t('mbbrowser.common.refresh') }}
      </el-button>
      <span class="text-xs text-gray-500">{{ t('mbbrowser.messages.refreshHint') }}</span>
      <span class="text-xs text-gray-500" data-testid="admin-message-counts">
        {{ t('mbbrowser.messages.counts', {
          open: statusCounts.open,
          read: statusCounts.read,
          resolved: statusCounts.resolved,
        }) }}
      </span>
    </div>

    <el-table v-loading="loading" :data="filteredMessages" stripe>
      <el-table-column :label="t('mbbrowser.messages.table.status')" width="110">
        <template #default="{ row }">
          <el-tag size="small" :type="statusTagType((row as AdminMessage).status)">
            {{ statusLabel((row as AdminMessage).status) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.messages.table.from')" min-width="120">
        <template #default="{ row }">
          {{ (row as AdminMessage).fromUsername }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.messages.table.browser')" min-width="180">
        <template #default="{ row }">
          <span>{{ (row as AdminMessage).browserName }}</span>
          <span class="ml-1 font-mono text-xs text-gray-400">
            {{ (row as AdminMessage).browserId?.slice(0, 8) }}
          </span>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.messages.table.kind')" width="130">
        <template #default="{ row }">
          {{ kindLabel((row as AdminMessage).kind) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.messages.table.body')" min-width="300">
        <template #default="{ row }">
          <p class="whitespace-pre-wrap break-words text-sm text-gray-700">
            {{ (row as AdminMessage).body }}
          </p>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.messages.replyBody')" min-width="280">
        <template #default="{ row }">
          <p
            v-if="(row as AdminMessage).replyBody"
            class="whitespace-pre-wrap break-words text-sm text-gray-700"
          >
            {{ (row as AdminMessage).replyBody }}
          </p>
          <span v-else class="text-xs text-gray-400">{{ t('mbbrowser.messages.noReply') }}</span>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.messages.table.createdAt')" width="200">
        <template #default="{ row }">
          {{ formatDateValue((row as AdminMessage).createdAt) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.messages.table.actions')" width="280" fixed="right">
        <template #default="{ row }">
          <el-button
            link
            type="primary"
            @click="openReply(row as AdminMessage)"
          >
            {{ t('mbbrowser.messages.reply') }}
          </el-button>
          <el-button
            v-if="(row as AdminMessage).status === 'open'"
            link
            type="primary"
            :loading="updatingId === (row as AdminMessage).id"
            @click="updateStatus(row as AdminMessage, 'read')"
          >
            {{ t('mbbrowser.messages.markRead') }}
          </el-button>
          <el-button
            v-if="(row as AdminMessage).status !== 'resolved'"
            link
            type="success"
            :loading="updatingId === (row as AdminMessage).id"
            @click="updateStatus(row as AdminMessage, 'resolved')"
          >
            {{ t('mbbrowser.messages.markResolved') }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>
    <p v-if="truncated" class="mt-2 text-xs text-gray-500" data-testid="list-truncated-hint">
      {{ t('mbbrowser.common.truncatedHint', { count: LIST_LIMIT }) }}
    </p>

    <el-dialog
      v-model="replyVisible"
      :title="t('mbbrowser.messages.replyTitle', { name: replyTarget?.fromUsername ?? '' })"
      width="560px"
    >
      <p class="mb-2 text-xs text-gray-500">
        {{ replyTarget?.browserName }}
      </p>
      <p class="mb-3 whitespace-pre-wrap break-words rounded bg-gray-50 p-2 text-sm text-gray-600">
        {{ replyTarget?.body }}
      </p>
      <el-input
        v-model="replyBody"
        type="textarea"
        :rows="5"
        maxlength="2000"
        show-word-limit
        :placeholder="t('mbbrowser.messages.replyPlaceholder')"
      />
      <template #footer>
        <el-button @click="replyVisible = false">
          {{ t('mbbrowser.common.cancel') }}
        </el-button>
        <el-button type="primary" :loading="replying" :disabled="!replyBody.trim()" @click="submitReply">
          {{ replying ? t('mbbrowser.messages.replySending') : t('mbbrowser.messages.replySend') }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>
