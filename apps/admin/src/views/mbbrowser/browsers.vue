<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  Browser,
  BrowserBatchAction,
  BrowserBatchItemResult,
  BrowserBatchPayload,
  BrowserGroupSummary,
  BrowserListFilters,
  BrowserTagSummary,
} from '@mb-browser/shared'
import { createLatestRequestGate } from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { formatDate } from '@/utils/format-date'
import { ElMessage, ElMessageBox } from 'element-plus'
import BrowserAdminDialog from './BrowserAdminDialog.vue'
import BrowserMetadataAdminDialog from './BrowserMetadataAdminDialog.vue'
import BrowserSnapshotsAdminDialog from './BrowserSnapshotsAdminDialog.vue'
import BrowserCloneAdminDialog from './BrowserCloneAdminDialog.vue'
import BrowserOwnerAdminDialog from './BrowserOwnerAdminDialog.vue'

defineOptions({ name: 'MbBrowsers' })

type BrowserTreeBrowserRow = Browser & { rowType: 'browser' }

interface BrowserTreeGroupRow {
  rowType: 'group'
  id: string
  name: string
  browserCount: number
  children: BrowserTreeBrowserRow[]
}

type BrowserTreeRow = BrowserTreeGroupRow | BrowserTreeBrowserRow

const browsers = ref<Browser[]>([])
const loading = ref(false)
const newName = ref('')
const browserVisible = ref(false)
const metadataVisible = ref(false)
const historyVisible = ref(false)
const cloneVisible = ref(false)
const ownerVisible = ref(false)
const selectedBrowser = ref<Browser | null>(null)
const metadataBrowser = ref<Browser | null>(null)
const historyBrowser = ref<Browser | null>(null)
const cloneBrowser = ref<Browser | null>(null)
const ownerBrowser = ref<Browser | null>(null)
const filterTagId = ref('')
const filterGroupId = ref('')
const filterOwner = ref('')
const searchQuery = ref('')
const batchTagId = ref('')
const batchGroupId = ref('')
const batchRunning = ref(false)
const selectedIds = ref<Set<string>>(new Set())
const selectedCount = computed(() => selectedIds.value.size)
const groupOptions = ref<BrowserGroupSummary[]>([])
const tagOptions = ref<BrowserTagSummary[]>([])
const batchResultVisible = ref(false)
const batchResults = ref<BrowserBatchItemResult[]>([])
const lastBatch = ref<{
  action: BrowserBatchAction
  payload?: BrowserBatchPayload
  adminOnly: boolean
} | null>(null)
const { t, locale } = useI18n()
const apiErrorMessage = useApiErrorMessage()

const ownerOptions = computed(() => {
  const names = new Set<string>()
  for (const browser of browsers.value) {
    if (browser.ownerUsername)
      names.add(browser.ownerUsername)
  }
  return [...names].sort((a, b) => a.localeCompare(b))
})

const filteredBrowsers = computed(() => {
  const query = searchQuery.value.trim().toLowerCase()
  return browsers.value.filter((browser) => {
    if (filterGroupId.value === '__none__' && browser.groupId)
      return false
    if (filterGroupId.value && filterGroupId.value !== '__none__' && browser.groupId !== filterGroupId.value)
      return false
    if (filterOwner.value === '__pool__' && !browser.isPool)
      return false
    if (filterOwner.value && filterOwner.value !== '__pool__' && browser.ownerUsername !== filterOwner.value)
      return false
    if (!query)
      return true
    return browser.name.toLowerCase().includes(query)
      || browser.id.toLowerCase().includes(query)
      || (browser.notes?.toLowerCase().includes(query) ?? false)
      || (browser.ownerUsername?.toLowerCase().includes(query) ?? false)
      || browser.tags.some(tag => tag.label.toLowerCase().includes(query))
  })
})

const treeRows = computed<BrowserTreeRow[]>(() => {
  const grouped = new Map<string, BrowserTreeBrowserRow[]>()
  const ungrouped: BrowserTreeBrowserRow[] = []

  for (const browser of filteredBrowsers.value) {
    const row: BrowserTreeBrowserRow = { ...browser, rowType: 'browser' }
    if (browser.groupId)
      grouped.set(browser.groupId, [...(grouped.get(browser.groupId) ?? []), row])
    else
      ungrouped.push(row)
  }

  const rows: BrowserTreeRow[] = []

  for (const group of groupOptions.value) {
    const children = grouped.get(group.id)
    if (!children?.length)
      continue
    grouped.delete(group.id)
    rows.push({
      rowType: 'group',
      id: `group:${group.id}`,
      name: group.name,
      browserCount: children.length,
      children,
    })
  }

  for (const [groupId, children] of grouped) {
    if (!children.length)
      continue
    rows.push({
      rowType: 'group',
      id: `group:${groupId}`,
      name: children[0]?.groupName ?? groupId,
      browserCount: children.length,
      children,
    })
  }

  rows.push(...ungrouped)
  return rows
})

function isBrowserRow(row: BrowserTreeRow): row is BrowserTreeBrowserRow {
  return row.rowType === 'browser'
}

function isGroupRow(row: BrowserTreeRow): row is BrowserTreeGroupRow {
  return row.rowType === 'group'
}

function truncateNotes(notes: string | null, max = 48): string {
  if (!notes)
    return t('mbbrowser.common.emDash')
  const trimmed = notes.trim()
  if (trimmed.length <= max)
    return trimmed
  return `${trimmed.slice(0, max)}…`
}

function formatDateValue(value: string | null | undefined): string {
  return formatDate(value, locale.value, t('mbbrowser.common.emDash'))
}

function buildListFilters(): BrowserListFilters {
  const filters: BrowserListFilters = {}
  if (filterTagId.value)
    filters.tagId = filterTagId.value
  return filters
}

async function fetchFilterOptions() {
  try {
    const api = await getMbApi()
    const [groups, tags] = await Promise.all([
      api.listBrowserGroups(),
      api.listBrowserTags(),
    ])
    groupOptions.value = groups
    tagOptions.value = tags
  }
  catch {
    groupOptions.value = []
    tagOptions.value = []
  }
}

// 筛选连续切换时，先发的慢响应不能覆盖后发的结果
const listGate = createLatestRequestGate()

async function fetchData() {
  const ticket = listGate.begin()
  loading.value = true
  try {
    const list = await (await getMbApi()).listBrowsers(buildListFilters())
    if (!listGate.isLatest(ticket))
      return
    browsers.value = list
    const visible = new Set(list.map(browser => browser.id))
    selectedIds.value = new Set([...selectedIds.value].filter(id => visible.has(id)))
  }
  catch (e) {
    if (listGate.isLatest(ticket))
      ElMessage.error(apiErrorMessage(e, 'mbbrowser.browsers.loadFailed'))
  }
  finally {
    if (listGate.isLatest(ticket))
      loading.value = false
  }
}

function isSelected(id: string): boolean {
  return selectedIds.value.has(id)
}

function toggleSelect(id: string, checked: unknown): void {
  const next = new Set(selectedIds.value)
  if (checked)
    next.add(id)
  else
    next.delete(id)
  selectedIds.value = next
}

function selectAllVisible(): void {
  selectedIds.value = new Set(filteredBrowsers.value.map(browser => browser.id))
}

function clearSelection(): void {
  selectedIds.value = new Set()
}

function clearFilters(): void {
  filterTagId.value = ''
  filterGroupId.value = ''
  filterOwner.value = ''
  searchQuery.value = ''
}

function batchResultName(browserId: string): string {
  return browsers.value.find(browser => browser.id === browserId)?.name ?? browserId
}

async function runBatch(
  action: BrowserBatchAction,
  payload?: BrowserBatchPayload,
  adminOnly = false,
  idsOverride?: string[],
): Promise<void> {
  const ids = idsOverride ?? [...selectedIds.value]
  if (ids.length === 0)
    return

  batchRunning.value = true
  try {
    const api = await getMbApi()
    const result = adminOnly
      ? await api.batchAdminBrowsers({ ids, action, payload })
      : await api.batchBrowsers({ ids, action, payload })

    batchResults.value = result.results
    lastBatch.value = { action, payload, adminOnly }
    const text = t('mbbrowser.browsers.batch.result', {
      succeeded: result.succeeded,
      failed: result.failed,
    })
    if (result.failed > 0) {
      batchResultVisible.value = true
      ElMessage.warning(text)
    }
    else {
      batchResultVisible.value = false
      ElMessage.success(text)
    }

    clearSelection()
    await fetchData()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.browsers.batch.failed'))
  }
  finally {
    batchRunning.value = false
  }
}

async function batchTag(action: 'tag_add' | 'tag_remove'): Promise<void> {
  if (!batchTagId.value)
    return
  await runBatch(action, { tagIds: [batchTagId.value] })
}

async function batchGroup(): Promise<void> {
  if (!batchGroupId.value)
    return
  await runBatch('group_set', {
    groupId: batchGroupId.value === '__none__' ? null : batchGroupId.value,
  })
}

async function batchDelete(): Promise<void> {
  if (selectedCount.value === 0)
    return
  const confirmed = await ElMessageBox.confirm(
    t('mbbrowser.browsers.batch.deleteConfirm', { count: selectedCount.value }),
    t('mbbrowser.common.confirm'),
    { type: 'warning' },
  ).catch(() => false)
  if (!confirmed)
    return
  await runBatch('delete', undefined, true)
}

async function batchClone(): Promise<void> {
  if (selectedCount.value === 0)
    return
  const result = await ElMessageBox.prompt(
    t('mbbrowser.browsers.batch.clonePrefix'),
    t('mbbrowser.browsers.batch.cloneTitle'),
    { inputPlaceholder: t('mbbrowser.browsers.batch.clonePrefix') },
  ).catch(() => null)
  if (!result)
    return
  const prefix = result.value?.trim()
  await runBatch('clone', prefix ? { namePrefix: prefix } : undefined, true)
}

async function retryFailedBatch(): Promise<void> {
  const batch = lastBatch.value
  const failedIds = batchResults.value.filter(item => !item.ok).map(item => item.id)
  if (!batch || failedIds.length === 0 || batchRunning.value)
    return
  await runBatch(batch.action, batch.payload, batch.adminOnly, failedIds)
}

async function createBrowser() {
  const name = newName.value.trim()
  if (!name)
    return
  try {
    await (await getMbApi()).createBrowser({ name })
    newName.value = ''
    await fetchData()
    ElMessage.success(t('mbbrowser.browsers.created'))
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.browsers.createFailed'))
  }
}

function openBrowser(row: Browser) {
  selectedBrowser.value = row
  browserVisible.value = true
}

function openMetadata(row: Browser) {
  metadataBrowser.value = row
  metadataVisible.value = true
}

function openHistory(row: Browser) {
  historyBrowser.value = row
  historyVisible.value = true
}

function openClone(row: Browser) {
  cloneBrowser.value = row
  cloneVisible.value = true
}

function openOwner(row: Browser) {
  ownerBrowser.value = row
  ownerVisible.value = true
}

function onCloned(browser: Browser) {
  void fetchData()
  ElMessage.info(t('mbbrowser.browserClone.createdId', { id: browser.id.slice(0, 8) }))
}

onMounted(() => {
  void fetchFilterOptions()
  void fetchData()
})

/** 筛选会隐藏已选行；清空选择，避免对不可见 Browser 执行批量操作。 */
watch([filterTagId, searchQuery, filterGroupId, filterOwner], () => {
  clearSelection()
})

watch(filterTagId, () => {
  void fetchData()
})
</script>

<template>
  <div class="p-4">
    <div class="mb-4">
      <h2 class="text-lg font-semibold">
        {{ t('mbbrowser.browsers.title') }}
      </h2>
      <p class="text-sm text-gray-500">
        {{ t('mbbrowser.browsers.description') }}
      </p>
    </div>

    <div class="mb-4 flex flex-wrap items-end gap-3">
      <el-input v-model="newName" :placeholder="t('mbbrowser.browsers.newBrowserName')" style="max-width: 220px" />
      <el-button type="primary" :disabled="!newName.trim()" @click="createBrowser">
        {{ t('mbbrowser.browsers.create') }}
      </el-button>
      <el-button @click="fetchData">
        {{ t('mbbrowser.common.refresh') }}
      </el-button>
      <el-select
        v-model="filterTagId"
        clearable
        :placeholder="t('mbbrowser.browsers.filterByTag')"
        style="width: 180px"
      >
        <el-option value="" :label="t('mbbrowser.browsers.allTags')" />
        <el-option
          v-for="tag in tagOptions"
          :key="tag.id"
          :value="tag.id"
          :label="tag.label"
        />
      </el-select>
      <el-input
        v-model="searchQuery"
        clearable
        :placeholder="t('mbbrowser.browsers.searchPlaceholder')"
        style="width: 240px"
        data-testid="admin-browser-search"
      />
      <el-select
        v-model="filterGroupId"
        clearable
        data-testid="admin-browser-filter-group"
        :placeholder="t('mbbrowser.browsers.filterByGroup')"
        style="width: 180px"
      >
        <el-option :label="t('mbbrowser.browsers.allGroups')" value="" />
        <el-option :label="t('mbbrowser.browsers.ungroupedOnly')" value="__none__" />
        <el-option
          v-for="group in groupOptions"
          :key="group.id"
          :value="group.id"
          :label="group.name"
        />
      </el-select>
      <el-select
        v-model="filterOwner"
        clearable
        data-testid="admin-browser-filter-owner"
        :placeholder="t('mbbrowser.browsers.filterByOwner')"
        style="width: 180px"
      >
        <el-option :label="t('mbbrowser.browsers.allOwners')" value="" />
        <el-option :label="t('mbbrowser.browsers.poolOnly')" value="__pool__" />
        <el-option
          v-for="owner in ownerOptions"
          :key="owner"
          :value="owner"
          :label="owner"
        />
      </el-select>
      <el-button data-testid="admin-browser-clear-filters" @click="clearFilters">
        {{ t('mbbrowser.browsers.clearFilters') }}
      </el-button>
    </div>

    <div
      v-if="selectedCount"
      class="mb-3 flex flex-wrap items-center gap-2 rounded border border-gray-200 bg-gray-50 px-3 py-2"
    >
      <span class="text-sm font-medium">
        {{ t('mbbrowser.browsers.batch.selected', { count: selectedCount }) }}
      </span>
      <el-button size="small" @click="selectAllVisible">
        {{ t('mbbrowser.browsers.batch.selectAll') }}
      </el-button>
      <el-button size="small" @click="clearSelection">
        {{ t('mbbrowser.browsers.batch.clear') }}
      </el-button>

      <el-select
        v-model="batchTagId"
        clearable
        size="small"
        :placeholder="t('mbbrowser.browsers.batch.tagPlaceholder')"
        style="width: 160px"
      >
        <el-option v-for="tag in tagOptions" :key="tag.id" :value="tag.id" :label="tag.label" />
      </el-select>
      <el-button size="small" :disabled="!batchTagId || batchRunning" @click="batchTag('tag_add')">
        {{ t('mbbrowser.browsers.batch.tagAdd') }}
      </el-button>
      <el-button size="small" :disabled="!batchTagId || batchRunning" @click="batchTag('tag_remove')">
        {{ t('mbbrowser.browsers.batch.tagRemove') }}
      </el-button>

      <el-select
        v-model="batchGroupId"
        size="small"
        :placeholder="t('mbbrowser.browsers.batch.groupPlaceholder')"
        style="width: 160px"
      >
        <el-option value="__none__" :label="t('mbbrowser.browsers.batch.groupNone')" />
        <el-option v-for="group in groupOptions" :key="group.id" :value="group.id" :label="group.name" />
      </el-select>
      <el-button size="small" :disabled="!batchGroupId || batchRunning" @click="batchGroup">
        {{ t('mbbrowser.browsers.batch.groupSet') }}
      </el-button>

      <el-button type="danger" size="small" :disabled="batchRunning" @click="batchDelete">
        {{ t('mbbrowser.browsers.batch.delete') }}
      </el-button>
      <el-button size="small" :disabled="batchRunning" @click="batchClone">
        {{ t('mbbrowser.browsers.batch.clone') }}
      </el-button>
    </div>

    <el-table
      v-loading="loading"
      :data="treeRows"
      row-key="id"
      stripe
      :tree-props="{ children: 'children' }"
      :default-expand-all="false"
    >
      <el-table-column width="48">
        <template #default="{ row }">
          <el-checkbox
            v-if="isBrowserRow(row as BrowserTreeRow)"
            :model-value="isSelected((row as Browser).id)"
            @change="toggleSelect((row as Browser).id, $event)"
          />
        </template>
      </el-table-column>
      <el-table-column prop="name" :label="t('mbbrowser.browsers.table.name')" min-width="180">
        <template #default="{ row }">
          <span v-if="isGroupRow(row as BrowserTreeRow)" class="font-semibold text-gray-800">
            {{ (row as BrowserTreeGroupRow).name }}
            <span class="ml-1 text-xs font-normal text-gray-500">
              {{ t('mbbrowser.browsers.groupBrowserCount', { count: (row as BrowserTreeGroupRow).browserCount }) }}
            </span>
          </span>
          <span v-else>{{ (row as Browser).name }}</span>
        </template>
      </el-table-column>
      <el-table-column prop="id" :label="t('mbbrowser.browsers.table.id')" min-width="260">
        <template #default="{ row }">
          <span v-if="isBrowserRow(row as BrowserTreeRow)" class="font-mono text-xs">{{ (row as Browser).id }}</span>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.browsers.table.tags')" min-width="180">
        <template #default="{ row }">
          <template v-if="isBrowserRow(row as BrowserTreeRow) && (row as Browser).tags.length">
            <el-tag
              v-for="tag in (row as Browser).tags"
              :key="tag.id"
              size="small"
              class="mr-1 mb-1"
              :color="tag.color ?? undefined"
              effect="plain"
            >
              {{ tag.label }}
            </el-tag>
          </template>
          <span v-else-if="isBrowserRow(row as BrowserTreeRow)" class="text-xs text-gray-400">
            {{ t('mbbrowser.common.emDash') }}
          </span>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.browsers.table.owner')" min-width="140">
        <template #default="{ row }">
          <template v-if="isBrowserRow(row as BrowserTreeRow)">
            <el-tag v-if="(row as Browser).isPool" size="small" type="info">
              {{ t('mbbrowser.browsers.ownerDialog.pool') }}
            </el-tag>
            <span v-else>{{ (row as Browser).ownerUsername ?? t('mbbrowser.common.emDash') }}</span>
          </template>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.browsers.table.notes')" min-width="160">
        <template #default="{ row }">
          <span
            v-if="isBrowserRow(row as BrowserTreeRow)"
            class="text-sm text-gray-600"
            :title="(row as Browser).notes ?? undefined"
          >
            {{ truncateNotes((row as Browser).notes) }}
          </span>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.browsers.table.fingerprint')" min-width="120">
        <template #default="{ row }">
          <span v-if="isBrowserRow(row as BrowserTreeRow)">{{ (row as Browser).fingerprintSeed ?? t('mbbrowser.common.emDash') }}</span>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.browsers.table.updated')" min-width="180">
        <template #default="{ row }">
          <span v-if="isBrowserRow(row as BrowserTreeRow)">{{ formatDateValue((row as Browser).updatedAt) }}</span>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.common.actions')" width="400" fixed="right">
        <template #default="scope">
          <template v-if="isBrowserRow(scope.row as BrowserTreeRow)">
            <el-button link type="primary" @click="openBrowser(scope.row as Browser)">
              {{ t('mbbrowser.browsers.actions.browser') }}
            </el-button>
            <el-button link type="primary" @click="openMetadata(scope.row as Browser)">
              {{ t('mbbrowser.browsers.actions.metadata') }}
            </el-button>
            <el-button link type="primary" @click="openHistory(scope.row as Browser)">
              {{ t('mbbrowser.browsers.actions.history') }}
            </el-button>
            <el-button link type="primary" @click="openClone(scope.row as Browser)">
              {{ t('mbbrowser.browsers.actions.clone') }}
            </el-button>
            <el-button link type="primary" @click="openOwner(scope.row as Browser)">
              {{ t('mbbrowser.browsers.actions.owner') }}
            </el-button>
          </template>
        </template>
      </el-table-column>
    </el-table>

    <el-dialog
      v-model="batchResultVisible"
      :title="t('mbbrowser.browsers.batch.detailTitle')"
      width="640px"
      data-testid="admin-batch-result-dialog"
    >
      <p class="mb-3 text-sm text-gray-500">
        {{ t('mbbrowser.browsers.batch.retryHint') }}
      </p>
      <el-table :data="batchResults" stripe max-height="24rem">
        <el-table-column :label="t('mbbrowser.browsers.batch.table.browser')" min-width="220">
          <template #default="{ row }">
            {{ batchResultName((row as BrowserBatchItemResult).id) }}
          </template>
        </el-table-column>
        <el-table-column :label="t('mbbrowser.browsers.batch.table.status')" width="100">
          <template #default="{ row }">
            <el-tag size="small" :type="(row as BrowserBatchItemResult).ok ? 'success' : 'danger'">
              {{ (row as BrowserBatchItemResult).ok
                ? t('mbbrowser.browsers.batch.table.ok')
                : t('mbbrowser.browsers.batch.table.failed') }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column :label="t('mbbrowser.browsers.batch.table.error')" min-width="220">
          <template #default="{ row }">
            <div v-if="(row as BrowserBatchItemResult).error" class="space-y-0.5">
              <span class="text-xs text-gray-600">{{ t('mbbrowser.browsers.batch.table.failedHint') }}</span>
              <span
                class="block text-[11px] text-gray-400"
                :title="(row as BrowserBatchItemResult).error"
              >
                {{ (row as BrowserBatchItemResult).error }}
              </span>
            </div>
            <span v-else class="text-xs text-gray-400">{{ t('mbbrowser.common.emDash') }}</span>
          </template>
        </el-table-column>
      </el-table>
      <template #footer>
        <el-button @click="batchResultVisible = false">
          {{ t('mbbrowser.common.close') }}
        </el-button>
        <el-button
          type="primary"
          data-testid="admin-batch-retry-failed"
          :disabled="batchRunning || !batchResults.some(item => !item.ok)"
          @click="retryFailedBatch"
        >
          {{ t('mbbrowser.browsers.batch.retryFailed') }}
        </el-button>
      </template>
    </el-dialog>

    <BrowserAdminDialog
      v-if="selectedBrowser"
      v-model:visible="browserVisible"
      :browser-id="selectedBrowser.id"
      :browser-name="selectedBrowser.name"
    />

    <BrowserMetadataAdminDialog
      v-if="metadataBrowser"
      v-model:visible="metadataVisible"
      :browser-id="metadataBrowser.id"
      :browser-name="metadataBrowser.name"
      @saved="fetchData"
    />

    <BrowserSnapshotsAdminDialog
      v-if="historyBrowser"
      v-model:visible="historyVisible"
      :browser-id="historyBrowser.id"
      :browser-name="historyBrowser.name"
    />

    <BrowserCloneAdminDialog
      v-if="cloneBrowser"
      v-model:visible="cloneVisible"
      :browser-id="cloneBrowser.id"
      :browser-name="cloneBrowser.name"
      @cloned="onCloned"
    />

    <BrowserOwnerAdminDialog
      v-if="ownerBrowser"
      v-model:visible="ownerVisible"
      :browser-id="ownerBrowser.id"
      :browser-name="ownerBrowser.name"
      :owner-user-id="ownerBrowser.ownerUserId"
      @saved="fetchData"
    />
  </div>
</template>
