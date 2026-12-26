<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Browser, BrowserGroupSummary, BrowserTagSummary } from '@mb-browser/shared'
import { trailingDebounce } from '@mb-browser/shared'
import BrowserDialog from '../components/BrowserDialog.vue'
import BrowserCloneDialog from '../components/BrowserCloneDialog.vue'
import BrowserPackageExportDialog from '../components/BrowserPackageExportDialog.vue'
import BrowserSharingDialog from '../components/BrowserSharingDialog.vue'
import BrowserExtensionsDialog from '../components/BrowserExtensionsDialog.vue'
import BrowserMessageDialog from '../components/BrowserMessageDialog.vue'
import SyncConflictDialog from '../components/SyncConflictDialog.vue'
import ActionErrorNotice from '../components/ActionErrorNotice.vue'
import BrowserMoreActionsDialog, { type BrowserActionItem } from '../components/BrowserMoreActionsDialog.vue'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import { useDialogA11y } from '../composables/useDialogA11y'
import { useTheme } from '../composables/useTheme'
import { useBrowserStore } from '../stores/browser'
import { deriveTagTextColor } from '../utils/color'

type BrowserTreeBrowserRow = Browser & { rowType: 'browser' }

interface BrowserTreeGroupRow {
  rowType: 'group'
  id: string
  groupId: string
  name: string
  browserCount: number
  children: BrowserTreeBrowserRow[]
}

type BrowserTreeRow = BrowserTreeGroupRow | BrowserTreeBrowserRow

interface FlatRow {
  rowType: 'group' | 'browser'
  depth: number
  id: string
  group?: BrowserTreeGroupRow
  browser?: BrowserTreeBrowserRow
}

const store = useBrowserStore()
const { isDark } = useTheme()
const { t, te } = useI18n()

const filterTagId = ref('')
const filterGroup = ref('')
const filterQuery = ref('')
const tagOptions = ref<BrowserTagSummary[]>([])
const groupOptions = ref<BrowserGroupSummary[]>([])
const expandedGroups = ref<Record<string, boolean>>({})

const dialogVisible = ref(false)
const dialogMode = ref<'create' | 'edit'>('create')
const dialogBrowser = ref<Browser | null>(null)

const cloneVisible = ref(false)
const cloneBrowser = ref<Browser | null>(null)
const packageExportVisible = ref(false)
const packageExportBrowser = ref<Browser | null>(null)
const cloneSuccess = ref<string | null>(null)

// ADR-018：归属 / 分享 / 留言
const sharingVisible = ref(false)
const sharingBrowser = ref<Browser | null>(null)
const extensionsVisible = ref(false)
const extensionsBrowser = ref<Browser | null>(null)
const messageVisible = ref(false)
const messageBrowser = ref<Browser | null>(null)
const messageSentNotice = ref<string | null>(null)

const actionsVisible = ref(false)
const actionsBrowser = ref<Browser | null>(null)
const confirmVisible = ref(false)
const confirmTitle = ref('')
const confirmBody = ref('')
const confirmLabel = ref('')
const confirmDanger = ref(false)
const confirmAction = ref<() => void>(() => {})
const precheckError = ref<string | null>(null)

const portableAuthNotice = computed(() => {
  const hit = store.runningInstances.find(i => i.portableAuthRestored && i.status === 'running')
  return hit ? t('home.portableAuthRestored') : null
})

interface SessionPrecheckItemView {
  id: string
  ok: boolean
  severity: 'error' | 'warn' | 'info'
  messageCode?: string
  params?: Record<string, string | number>
  message: string
}

interface SessionPrecheckResultView {
  ok: boolean
  advisoryCode?: string
  advisory: string
  checks: SessionPrecheckItemView[]
}

/** 预检消息码 → 本地化文案；未知码保留原始技术文案。 */
function precheckMessage(check: SessionPrecheckItemView): string {
  if (check.messageCode) {
    const key = `precheck.code.${check.messageCode}`
    if (te(key))
      return t(key, check.params ?? {})
  }
  return check.message
}

/** 预检 advisory 码 → 本地化文案；未知码保留原始技术文案。 */
function precheckAdvisory(result: SessionPrecheckResultView): string {
  if (result.advisoryCode) {
    const key = `precheck.advisory.${result.advisoryCode}`
    if (te(key))
      return t(key)
  }
  return result.advisory
}

const precheckVisible = ref(false)
const precheckBrowser = ref<Browser | null>(null)
const precheckResult = ref<SessionPrecheckResultView | null>(null)
// 预防性提示：预检同时展示云端占用（锁）状态
const lockStatusView = ref<{ locked: boolean, holderInstanceId?: string } | null>(null)

async function loadLockStatus(browserId: string) {
  lockStatusView.value = null
  try {
    if (!window.mbBrowser?.getLockStatus)
      return
    const status = await window.mbBrowser.getLockStatus(browserId)
    lockStatusView.value = { locked: status.locked, holderInstanceId: status.lock?.holderInstanceId }
  }
  catch {
    // 拉不到锁状态（API 不可用等）时保持 null，面板不显示该项
  }
}

async function runPrecheck(browser: Browser) {
  precheckBrowser.value = browser
  precheckResult.value = null
  precheckError.value = null
  precheckVisible.value = true
  void loadLockStatus(browser.id)
  try {
    precheckResult.value = await store.precheckBrowserSession(browser.id)
  }
  catch (err) {
    // 预检失败必须留在面板里说明原因，不能像“没点过”一样消失。
    store.clearActionError()
    precheckError.value = t('home.precheckFailed', {
      message: err instanceof Error ? err.message : String(err),
    })
  }
}

function closePrecheck() {
  precheckVisible.value = false
  precheckBrowser.value = null
  precheckResult.value = null
  precheckError.value = null
}

// 预检面板此前是内联浮层，没有 Esc 关闭与焦点约束；接入统一的弹窗可访问性
const precheckRoot = ref<HTMLElement | null>(null)
useDialogA11y(computed(() => precheckVisible.value), precheckRoot, closePrecheck)

/** 预检面板内直接发起接管：显式传 browserId（不再依赖启动失败的 lockHeldBrowserId） */
function requestTakeoverFromPrecheck() {
  const browser = precheckBrowser.value
  if (!browser)
    return
  closePrecheck()
  void store.requestTakeover(browser.id)
}

/** 高级入口：本次关闭不上传（替代原列表行按钮） */
function startNoUploadFromPrecheck() {
  const browser = precheckBrowser.value
  if (!browser)
    return
  closePrecheck()
  void store.launchBrowser(browser.id, { skipUploadOnStop: true }).catch(() => {})
}

let pollTimer: ReturnType<typeof setInterval> | null = null
let unsubscribeInstances: (() => void) | null = null
let unsubscribeShutdownCancelled: (() => void) | null = null
let unsubscribeShutdown: (() => void) | null = null
let unsubscribeTakeover: (() => void) | null = null

// 本端（锁持有者）收到其他设备的接管请求 → 弹出决策条
const takeoverIncoming = ref<{
  instanceId: string
  requestId: string
  browserId: string
  fromInstanceId: string
} | null>(null)
const takeoverDeciding = ref(false)
const takeoverDecisionError = ref<string | null>(null)

const takeoverBrowserName = computed(() => {
  const incoming = takeoverIncoming.value
  if (!incoming)
    return ''
  return store.browsers.find(b => b.id === incoming.browserId)?.name ?? incoming.browserId
})

/** 接管请求出现时：展开所在分组、清掉会隐藏目标的筛选、滚动并高亮对应行。 */
async function focusTakeoverTarget(browserId: string): Promise<void> {
  const browser = store.browsers.find(b => b.id === browserId)
  if (!browser)
    return

  if (browser.groupId)
    expandedGroups.value = { ...expandedGroups.value, [browser.groupId]: true }

  await nextTick()
  let target = document.querySelector<HTMLElement>(
    `tr[data-browser-id="${CSS.escape(browserId)}"]`,
  )
  if (!target && (filterTagId.value || filterGroup.value || filterQuery.value)) {
    filterTagId.value = ''
    filterGroup.value = ''
    filterQuery.value = ''
    await nextTick()
    target = document.querySelector<HTMLElement>(
      `tr[data-browser-id="${CSS.escape(browserId)}"]`,
    )
  }
  target?.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

watch(
  () => takeoverIncoming.value?.requestId,
  () => {
    if (takeoverIncoming.value)
      void focusTakeoverTarget(takeoverIncoming.value.browserId)
  },
)

function handleTakeoverDecision(decision: 'approved' | 'declined') {
  const incoming = takeoverIncoming.value
  if (!incoming || takeoverDeciding.value)
    return
  takeoverDeciding.value = true
  takeoverDecisionError.value = null
  void store
    .decideTakeover(incoming.instanceId, incoming.requestId, decision)
    .then(() => {
      takeoverIncoming.value = null
    })
    .catch((e) => {
      // 同意后关闭/上传失败必须可见，否则用户以为已交接
      takeoverDecisionError.value = e instanceof Error ? e.message : String(e)
    })
    .finally(() => {
      takeoverDeciding.value = false
    })
}

function onConflictDialogVisible(value: boolean): void {
  if (!value)
    store.dismissSyncConflict()
}

const filteredBrowsers = computed(() => {
  let list = store.browsers
  if (filterGroup.value === '__ungrouped__')
    list = list.filter(browser => !browser.groupId)
  else if (filterGroup.value)
    list = list.filter(browser => browser.groupId === filterGroup.value)
  if (filterTagId.value) {
    list = list.filter(browser =>
      browser.tags.some(tag => tag.id === filterTagId.value),
    )
  }
  const q = filterQuery.value.trim().toLowerCase()
  if (q) {
    list = list.filter(browser =>
      browser.name.toLowerCase().includes(q)
      || browser.id.toLowerCase().includes(q)
      || (browser.notes?.toLowerCase().includes(q) ?? false),
    )
  }
  return list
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
      groupId: group.id,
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
      groupId,
      name: children[0]?.groupName ?? groupId,
      browserCount: children.length,
      children,
    })
  }

  rows.push(...ungrouped)
  return rows
})

const flatRows = computed<FlatRow[]>(() => {
  const rows: FlatRow[] = []
  for (const row of treeRows.value) {
    if (row.rowType === 'group') {
      rows.push({ rowType: 'group', depth: 0, id: row.id, group: row })
      if (expandedGroups.value[row.id]) {
        for (const browser of row.children) {
          rows.push({ rowType: 'browser', depth: 1, id: browser.id, browser })
        }
      }
    }
    else {
      rows.push({ rowType: 'browser', depth: 0, id: row.id, browser: row })
    }
  }
  return rows
})

function isGroupExpanded(groupRowId: string): boolean {
  return !!expandedGroups.value[groupRowId]
}

function toggleGroup(groupRowId: string): void {
  expandedGroups.value[groupRowId] = !expandedGroups.value[groupRowId]
}

const selectedBrowserIds = ref<Set<string>>(new Set())
const selectedCount = computed(() => selectedBrowserIds.value.size)
const allVisibleSelected = computed(() => {
  const ids = filteredBrowsers.value.map(browser => browser.id)
  return ids.length > 0 && ids.every(id => selectedBrowserIds.value.has(id))
})
const batchStartableIds = computed(() =>
  filteredBrowsers.value
    .filter(browser => selectedBrowserIds.value.has(browser.id) && !store.instanceForBrowser(browser.id))
    .map(browser => browser.id),
)
const batchStoppableIds = computed(() =>
  filteredBrowsers.value
    .filter(browser => selectedBrowserIds.value.has(browser.id) && !!store.instanceForBrowser(browser.id))
    .map(browser => browser.id),
)

function isSelected(id: string): boolean {
  return selectedBrowserIds.value.has(id)
}

function toggleSelected(id: string, checked: unknown): void {
  const next = new Set(selectedBrowserIds.value)
  if (checked)
    next.add(id)
  else
    next.delete(id)
  selectedBrowserIds.value = next
}

function toggleSelectAll(checked: unknown): void {
  selectedBrowserIds.value = checked
    ? new Set(filteredBrowsers.value.map(browser => browser.id))
    : new Set()
}

function clearSelection(): void {
  selectedBrowserIds.value = new Set()
}

async function runBatchStart(): Promise<void> {
  const ids = [...batchStartableIds.value]
  if (ids.length === 0)
    return
  await store.batchStart(ids)
  clearSelection()
}

async function runBatchStop(): Promise<void> {
  const ids = [...batchStoppableIds.value]
  if (ids.length === 0)
    return
  await store.batchStop(ids)
  clearSelection()
}

function askBatchStop(): void {
  if (batchStoppableIds.value.length === 0)
    return
  confirmTitle.value = t('home.batchStopConfirmTitle')
  confirmBody.value = t('home.batchStopConfirmBody')
  confirmLabel.value = t('home.batchStopConfirmAction')
  confirmDanger.value = true
  confirmAction.value = () => { void runBatchStop() }
  confirmVisible.value = true
}

watch(
  () => store.browsers.map(browser => browser.id).join('|'),
  () => {
    const visible = new Set(store.browsers.map(browser => browser.id))
    selectedBrowserIds.value = new Set(
      [...selectedBrowserIds.value].filter(id => visible.has(id)),
    )
  },
)

async function loadFilterOptions(): Promise<void> {
  if (!window.mbBrowser?.listBrowserGroups || !window.mbBrowser.listBrowserTags)
    return
  try {
    const [groups, tags] = await Promise.all([
      window.mbBrowser.listBrowserGroups(),
      window.mbBrowser.listBrowserTags(),
    ])
    groupOptions.value = groups
    tagOptions.value = tags
  }
  catch {
    groupOptions.value = []
    tagOptions.value = []
  }
}

function truncateNotes(notes: string | null, max = 80): string | null {
  if (!notes?.trim())
    return null
  const trimmed = notes.trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`
}

/**
 * 标签色只染文字、圆点和极淡底色，避免整块高饱和色块抢走行内层级。
 * 文字色不直接用标签 hex（浅黄 / 纯白在亮色、深蓝在暗色都会掉到 1~1.6:1），
 * 而是按当前主题派生（读取 isDark → 切主题时自动重算）。
 */
function tagChipStyle(color: string | null): Record<string, string> | undefined {
  if (!color)
    return undefined
  const text = deriveTagTextColor(color, isDark.value)
  return {
    backgroundColor: `${color}1a`,
    borderColor: `${color}33`,
    ...(text ? { color: text } : {}),
  }
}

/** 名称列前缀方块：取首字，用作每行稳定的视觉锚点 */
function nameInitial(name: string): string {
  const trimmed = name.trim()
  return trimmed ? trimmed.charAt(0).toUpperCase() : '#'
}

const hasActiveFilter = computed(() =>
  Boolean(filterTagId.value || filterGroup.value || filterQuery.value.trim()),
)

/** 顶部提示区是否有内容：为空时不占位，避免表格上沿多出一条空白 */
const hasNotices = computed(() =>
  Boolean(
    takeoverIncoming.value
    || store.takeoverStatus !== 'idle'
    || store.error
    || cloneSuccess.value
    || messageSentNotice.value
    || portableAuthNotice.value
    || selectedCount.value > 0
    || store.batchFailures.length > 0,
  ),
)

function stopPolling(): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

function startPolling(): void {
  stopPolling()
  const hasSyncing = store.runningInstances.some(i => store.isSyncing(i))
  const intervalMs = hasSyncing ? 1000 : 5000
  pollTimer = setInterval(() => {
    void store.refreshInstances()
  }, intervalMs)
}

function openCreateDialog(): void {
  dialogMode.value = 'create'
  dialogBrowser.value = null
  dialogVisible.value = true
}

async function refreshBrowsers(): Promise<void> {
  await store.refresh()
  await loadFilterOptions()
  await Promise.all(store.browsers.map(browser => store.loadSyncStatus(browser.id, true)))
}

function openEditDialog(browser: Browser): void {
  dialogMode.value = 'edit'
  dialogBrowser.value = browser
  dialogVisible.value = true
}

function openCloneDialog(browser: Browser): void {
  cloneBrowser.value = browser
  cloneVisible.value = true
  cloneSuccess.value = null
}

function openSharingDialog(browser: Browser): void {
  sharingBrowser.value = browser
  sharingVisible.value = true
}

function openExtensionsDialog(browser: Browser): void {
  extensionsBrowser.value = browser
  extensionsVisible.value = true
}

function openMessageDialog(browser: Browser): void {
  messageBrowser.value = browser
  messageVisible.value = true
}

function browserName(browserId: string): string {
  return store.browsers.find(browser => browser.id === browserId)?.name ?? browserId
}

function openActions(browser: Browser): void {
  actionsBrowser.value = browser
  actionsVisible.value = true
}

function moreActionsFor(browser: Browser): BrowserActionItem[] {
  const instance = store.instanceForBrowser(browser.id)
  const actions: BrowserActionItem[] = []

  if (!instance) {
    actions.push({
      key: 'precheck',
      label: t('home.precheck'),
      hint: t('home.actions.precheckHint'),
    })
  }
  else {
    if (instance.status === 'error') {
      actions.push({
        key: 'retrySync',
        label: t('home.retrySync'),
        hint: t('home.actions.retrySyncHint'),
      })
    }
    if (!instance.skipUploadOnStop) {
      actions.push({
        key: 'skipSync',
        label: t('home.skipSync'),
        hint: t('home.actions.skipSyncHint'),
        danger: true,
        disabled: store.isSkippingSync(instance.instanceId),
      })
    }
    if (store.shouldShowForceUpload(browser.id)) {
      actions.push({
        key: 'forceUpload',
        label: t('home.forceUpload'),
        hint: t('home.actions.forceUploadHint'),
        disabled: store.isForceUploading(browser.id),
      })
    }
  }

  if (!instance && browser.capabilities.manage) {
    actions.push({
      key: 'exportPackage',
      label: t('home.exportPackage'),
      hint: t('home.actions.exportPackageHint'),
    })
  }
  if (!instance && browser.capabilities.clone) {
    actions.push({
      key: 'forkLaunch',
      label: t('home.forkLaunch'),
      hint: t('home.actions.forkLaunchHint'),
    })
    actions.push({
      key: 'clone',
      label: t('home.clone'),
      hint: t('home.actions.cloneHint'),
    })
  }
  if (browser.capabilities.share) {
    actions.push({
      key: 'share',
      label: t('home.share'),
      hint: t('home.actions.shareHint'),
    })
  }
  // ADR-020：扩展管理走 manage 权限
  if (browser.capabilities.manage) {
    actions.push({
      key: 'extensions',
      label: t('home.extensionsMenu'),
      hint: t('home.actions.extensionsHint'),
    })
  }
  if (!browser.capabilities.manage) {
    actions.push({
      key: 'messageAdmin',
      label: t('home.messageAdmin'),
      hint: t('home.actions.messageHint'),
    })
  }
  actions.push({
    key: 'settings',
    label: t('home.settings'),
    hint: instance ? t('home.actions.settingsRunningHint') : t('home.actions.settingsHint'),
    disabled: Boolean(instance) || !browser.capabilities.manage,
  })
  return actions
}

function runMoreAction(key: string): void {
  const browser = actionsBrowser.value
  if (!browser)
    return
  const instance = store.instanceForBrowser(browser.id)
  actionsVisible.value = false
  switch (key) {
    case 'precheck':
      void runPrecheck(browser)
      break
    case 'retrySync':
      if (instance)
        stopSafely(instance.instanceId)
      break
    case 'skipSync':
      if (instance)
        askSkipSync(instance.instanceId)
      break
    case 'forceUpload':
      askForceUpload(browser.id)
      break
    case 'forkLaunch':
      void store.forkLaunch(browser.id).catch(() => {})
      break
    case 'exportPackage':
      packageExportBrowser.value = browser
      packageExportVisible.value = true
      break
    case 'clone':
      openCloneDialog(browser)
      break
    case 'share':
      openSharingDialog(browser)
      break
    case 'extensions':
      openExtensionsDialog(browser)
      break
    case 'messageAdmin':
      openMessageDialog(browser)
      break
    case 'settings':
      openEditDialog(browser)
      break
  }
}

function stopSafely(instanceId: string, options?: { skipSync?: boolean }): void {
  void store.stopInstance(instanceId, options).catch(() => {})
}

function launchSafely(browserId: string): void {
  void store.launchBrowser(browserId).catch(() => {})
}

function forceUploadSafely(browserId: string): void {
  void store.forceUploadBrowser(browserId).catch(() => {})
}

function askForceUpload(browserId: string): void {
  confirmTitle.value = t('home.forceUploadConfirmTitle')
  confirmBody.value = t('home.forceUploadConfirmBody')
  confirmLabel.value = t('home.forceUploadConfirmAction')
  confirmDanger.value = true
  confirmAction.value = () => forceUploadSafely(browserId)
  confirmVisible.value = true
}

function askSkipSync(instanceId: string): void {
  confirmTitle.value = t('home.skipSyncConfirmTitle')
  confirmBody.value = t('home.skipSyncConfirmBody')
  confirmLabel.value = t('home.skipSyncConfirmAction')
  confirmDanger.value = true
  confirmAction.value = () => stopSafely(instanceId, { skipSync: true })
  confirmVisible.value = true
}

function runConfirm(): void {
  confirmAction.value()
}

function clearFilters(): void {
  filterTagId.value = ''
  filterGroup.value = ''
  filterQuery.value = ''
}

function primaryStatusView(browser: Browser): { label: string, className: string, detail: string } {
  const instance = store.instanceForBrowser(browser.id)
  const syncSummary = store.formatSyncStatusSummary(store.syncStatusByBrowser[browser.id])
  if (instance) {
    const detail = instance.error
      ? store.formatSyncFailure(instance)
      : [
          instance.skipUploadOnStop ? t('home.localOnly') : '',
          syncSummary,
        ].filter(Boolean).join(' · ')
    return {
      label: store.instanceStatusLabel(instance),
      className: statusBadgeClass(instance.status),
      detail,
    }
  }
  return {
    label: t('sync.instance.stopped'),
    className: '',
    detail: syncSummary,
  }
}

function onMessageSent(): void {
  messageSentNotice.value = t('home.message.sent')
  window.setTimeout(() => {
    messageSentNotice.value = null
  }, 4000)
}

function onDialogSaved(): void {
  void store.refresh()
}

function onCloned(browser: Browser): void {
  cloneSuccess.value = t('home.cloned', { name: browser.name })
  void store.refresh().then(() => {
    void store.loadSyncStatus(browser.id)
  })
}

/** 状态色调：圆点承担语义色，容器用同一色系的低透明度底 */
function statusBadgeClass(status: string): string {
  if (status === 'running')
    return 'mb-status--running'
  if (status === 'error')
    return 'mb-status--error'
  return 'mb-status--warn'
}

watch(
  () => store.runningInstances.some(i => store.isSyncing(i)),
  () => startPolling(),
)

onMounted(() => {
  void loadFilterOptions()
  void store.refresh().then(() => {
    for (const browser of store.browsers)
      void store.loadSyncStatus(browser.id)
  })
  startPolling()

  if (window.mbBrowser?.onInstancesChanged) {
    // 密集的 instances:changed（启动/停止各阶段）合并成一次刷新
    const refreshOnInstancesChanged = trailingDebounce(() => {
      void store.refresh({ silent: true, clearError: false })
      void loadFilterOptions()
    }, 150)
    const unsubscribe = window.mbBrowser.onInstancesChanged(() => refreshOnInstancesChanged())
    unsubscribeInstances = () => {
      refreshOnInstancesChanged.cancel()
      unsubscribe()
    }
  }

  if (window.mbBrowser?.onTakeoverIncoming) {
    unsubscribeTakeover = window.mbBrowser.onTakeoverIncoming((payload) => {
      takeoverIncoming.value = {
        instanceId: payload.instanceId,
        requestId: payload.request.id,
        browserId: payload.request.browserId,
        fromInstanceId: payload.request.fromInstanceId,
      }
      takeoverDecisionError.value = null
    })
  }

  if (window.mbBrowser?.onAppShuttingDown) {
    unsubscribeShutdown = window.mbBrowser.onAppShuttingDown(() => {
      stopPolling()
    })
  }
  if (window.mbBrowser?.onAppShutdownCancelled) {
    unsubscribeShutdownCancelled = window.mbBrowser.onAppShutdownCancelled(() => {
      void store.refresh({ silent: true, clearError: false })
      startPolling()
    })
  }
})

onUnmounted(() => {
  stopPolling()
  unsubscribeInstances?.()
  unsubscribeShutdown?.()
  unsubscribeShutdownCancelled?.()
  unsubscribeTakeover?.()
})
</script>

<template>
  <div class="mb-stack">
    <section class="mb-card">
      <div class="mb-card-head">
        <div class="flex min-w-0 items-center gap-2">
          <h2 class="mb-card-title">
            {{ t('home.browsers') }}
          </h2>
          <span class="mb-count" data-testid="browser-count">{{ filteredBrowsers.length }}</span>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          <button
            type="button"
            data-testid="browser-refresh-button"
            class="mb-icon-btn"
            :disabled="store.refreshing"
            :title="t('home.refresh')"
            :aria-label="t('home.refresh')"
            @click="refreshBrowsers"
          >
            <span
              class="i-carbon-renew size-4"
              :class="{ 'animate-spin': store.refreshing }"
              aria-hidden="true"
            />
          </button>
          <button
            type="button"
            data-testid="browser-create-button"
            class="mb-btn mb-btn--primary"
            @click="openCreateDialog"
          >
            <span class="i-carbon-add size-4" aria-hidden="true" />
            {{ t('home.create') }}
          </button>
        </div>
      </div>

      <!-- 工具栏：搜索 + 分组/标签筛选，独立一行，不与标题挤在同一条基线上 -->
      <div class="mb-toolbar">
        <div class="mb-search">
          <span class="mb-search-icon i-carbon-search size-3.5" aria-hidden="true" />
          <input
            v-model="filterQuery"
            type="search"
            data-testid="browser-search-filter"
            class="mb-input mb-input--sm"
            :placeholder="t('home.searchBrowsersPlaceholder')"
            :aria-label="t('home.searchBrowsers')"
          >
        </div>
        <label v-if="groupOptions.length" class="mb-field-inline">
          {{ t('home.filterByGroup') }}
          <select
            v-model="filterGroup"
            data-testid="browser-group-filter"
            class="mb-select mb-select--sm w-auto min-w-[8rem]"
          >
            <option value="">
              {{ t('home.allGroups') }}
            </option>
            <option value="__ungrouped__">
              {{ t('home.ungroupedOnly') }}
            </option>
            <option v-for="group in groupOptions" :key="group.id" :value="group.id">
              {{ group.name }}
            </option>
          </select>
        </label>
        <label v-if="tagOptions.length" class="mb-field-inline">
          {{ t('home.filterByTag') }}
          <select
            v-model="filterTagId"
            data-testid="browser-tag-filter"
            class="mb-select mb-select--sm w-auto min-w-[8rem]"
          >
            <option value="">
              {{ t('home.allTags') }}
            </option>
            <option v-for="tag in tagOptions" :key="tag.id" :value="tag.id">
              {{ tag.label }}
            </option>
          </select>
        </label>
        <button
          v-if="hasActiveFilter"
          type="button"
          class="mb-btn mb-btn--sm mb-btn--ghost"
          @click="clearFilters"
        >
          {{ t('home.clearFilters') }}
        </button>
      </div>

      <div class="mb-card-body mb-card-body--flush">
      <div v-if="hasNotices" class="mb-notices">
      <!-- 接管请求决策条（本端是锁持有者时） -->
      <div
        v-if="takeoverIncoming"
        class="mb-alert mb-alert--warn mb-3 sticky top-0 z-10 shadow-md"
        role="alertdialog"
        aria-modal="true"
        data-testid="takeover-incoming"
      >
        <div class="flex items-center justify-between gap-3">
          <span>
            {{ t('sync.takeoverIncoming', { name: takeoverBrowserName, device: takeoverIncoming.fromInstanceId }) }}
            <span class="ml-2 font-mono text-xs opacity-70">{{ takeoverIncoming.browserId.slice(0, 8) }}</span>
          </span>
          <span class="flex gap-2">
            <button
              data-testid="takeover-locate-button"
              class="mb-btn mb-btn--sm"
              @click="focusTakeoverTarget(takeoverIncoming.browserId)"
            >
              {{ t('sync.takeoverLocate') }}
            </button>
            <button
              data-testid="takeover-decline-button"
              class="mb-btn mb-btn--danger"
              :disabled="takeoverDeciding"
              @click="handleTakeoverDecision('declined')"
            >
              {{ t('sync.takeoverDecline') }}
            </button>
            <button
              data-testid="takeover-approve-button"
              class="mb-btn mb-btn--primary"
              :disabled="takeoverDeciding"
              @click="handleTakeoverDecision('approved')"
            >
              {{ t('sync.takeoverApprove') }}
            </button>
          </span>
        </div>
        <p v-if="takeoverDecisionError" class="mt-2 text-panel-danger" data-testid="takeover-decision-error">
          {{ t('sync.takeoverDecisionFailed', { message: takeoverDecisionError }) }}
        </p>
      </div>

      <!-- 请求方等待/拒绝/超时状态（独立于 error 条，刷新不会清掉） -->
      <div
        v-if="store.takeoverStatus !== 'idle'"
        class="mb-alert mb-alert--info mb-3"
        data-testid="takeover-status"
      >
        <span v-if="store.takeoverStatus === 'waiting'" data-testid="takeover-waiting">
          {{ store.takeoverHolderChanged ? t('sync.takeoverHolderChanged') : t('sync.takeoverWaiting') }}
        </span>
        <span v-else-if="store.takeoverStatus === 'declined'" data-testid="takeover-declined">
          {{ t('sync.takeoverDeclined') }}
        </span>
        <span v-else-if="store.takeoverStatus === 'expired'" data-testid="takeover-expired">
          {{ t('sync.takeoverExpired') }}
        </span>
        <span v-else-if="store.takeoverStatus === 'no-lock'" data-testid="takeover-no-lock">
          {{ t('sync.takeoverNoLock') }}
        </span>
        <div class="mt-2 flex flex-wrap gap-2">
          <button
            v-if="store.takeoverStatus === 'waiting' || store.takeoverStatus === 'expired'"
            data-testid="takeover-force-button"
            class="mb-btn mb-btn--sm"
            :disabled="!store.takeoverHolderStale"
            :title="store.takeoverHolderStale ? t('sync.takeoverForceHint') : t('sync.takeoverForceOnline')"
            @click="store.forceTakeover()"
          >
            {{ t('sync.takeoverForce') }}
          </button>
          <button
            data-testid="takeover-reset-button"
            class="mb-btn mb-btn--sm"
            @click="store.resetTakeover()"
          >
            {{ t('sync.takeoverReset') }}
          </button>
        </div>
        <p v-if="store.takeoverError" class="mt-2 text-panel-danger" data-testid="takeover-error">
          {{ store.takeoverError }}
        </p>
      </div>

      <ActionErrorNotice
        v-if="store.error"
        :message="store.error"
        :trace-id="store.errorTraceId"
        :code="store.errorCode"
        :can-retry="!!store.errorRetry"
        @retry="store.retryLastError()"
        @dismiss="store.clearActionError()"
      >
        <!-- 锁被他人持有 → 提供接管请求动作 -->
        <button
          v-if="store.lockHeldBrowserId && store.takeoverStatus === 'idle'"
          data-testid="takeover-request-button"
          class="mb-btn mb-btn--sm"
          @click="store.requestTakeover()"
        >
          {{ t('sync.takeoverRequest') }}
        </button>
      </ActionErrorNotice>
      <p
        v-if="cloneSuccess"
        class="mb-alert mb-alert--success mb-3"
      >
        {{ cloneSuccess }}
      </p>
      <p
        v-if="messageSentNotice"
        class="mb-alert mb-alert--info mb-3"
        data-testid="message-sent-notice"
      >
        {{ messageSentNotice }}
      </p>
      <p
        v-if="portableAuthNotice"
        class="mb-alert mb-alert--warn mb-3"
        data-testid="portable-auth-notice"
      >
        {{ portableAuthNotice }}
      </p>

      <div
        v-if="selectedCount"
        data-testid="browser-batch-toolbar"
        class="mb-3 flex flex-wrap items-center gap-2 rounded border border-panel-border bg-panel-surface px-3 py-2"
      >
        <span class="text-sm font-medium text-panel-text" data-testid="browser-batch-selected">
          {{ t('home.batch.selected', { count: selectedCount }) }}
        </span>
        <button
          type="button"
          class="mb-btn mb-btn--sm"
          data-testid="browser-batch-select-all"
          @click="toggleSelectAll(true)"
        >
          {{ t('home.batch.selectAll') }}
        </button>
        <button
          type="button"
          class="mb-btn mb-btn--sm"
          data-testid="browser-batch-clear"
          @click="clearSelection"
        >
          {{ t('home.batch.clear') }}
        </button>
        <button
          type="button"
          class="mb-btn mb-btn--sm mb-btn--primary"
          data-testid="browser-batch-start"
          :disabled="batchStartableIds.length === 0 || store.batchRunning"
          @click="runBatchStart"
        >
          {{ t('home.batch.start') }}
        </button>
        <button
          type="button"
          class="mb-btn mb-btn--sm mb-btn--danger"
          data-testid="browser-batch-stop"
          :disabled="batchStoppableIds.length === 0 || store.batchRunning"
          @click="askBatchStop"
        >
          {{ t('home.batch.stop') }}
        </button>
        <span v-if="store.batchProgress" class="text-xs text-panel-muted">
          {{ t('home.batch.progress', { done: store.batchProgress.done, total: store.batchProgress.total }) }}
        </span>
      </div>

      <div v-if="store.batchFailures.length" class="mb-alert mb-alert--warn mb-3" data-testid="batch-failures">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span>{{ t('home.batch.failures', { count: store.batchFailures.length }, store.batchFailures.length) }}</span>
          <button
            type="button"
            class="mb-btn mb-btn--sm"
            :disabled="store.batchRunning"
            @click="store.retryFailedBatch()"
          >
            {{ t('home.batch.retryFailed') }}
          </button>
        </div>
        <ul class="mt-2 space-y-1 text-xs">
          <li v-for="failure in store.batchFailures" :key="failure.browserId">
            {{ t('home.batch.failureItem', { name: browserName(failure.browserId), message: failure.message }) }}
          </li>
        </ul>
      </div>

      </div>

      <div v-if="flatRows.length" class="mb-table-wrap">
        <table class="mb-table">
          <colgroup>
            <col style="width: 44px">
            <col style="width: 32%">
            <col style="width: 92px">
            <col>
            <col style="width: 148px">
            <col style="width: 208px">
          </colgroup>
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  :checked="allVisibleSelected"
                  :aria-label="t('home.batch.selectAll')"
                  @change="toggleSelectAll(($event.target as HTMLInputElement).checked)"
                >
              </th>
              <th>
                {{ t('home.table.name') }}
              </th>
              <th>
                {{ t('home.table.id') }}
              </th>
              <th>
                {{ t('home.table.tags') }}
              </th>
              <th>
                {{ t('home.table.status') }}
              </th>
              <th class="text-right">
                {{ t('home.table.actions') }}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="row in flatRows"
              :key="row.id"
              :class="[
                row.browser && takeoverIncoming?.browserId === row.browser.id ? 'mb-row--takeover-target' : '',
                row.rowType === 'group' ? 'mb-group-row' : '',
              ]"
              :data-browser-id="row.browser?.id"
              :data-testid="row.browser ? `browser-row-${row.browser.id}` : undefined"
            >
              <template v-if="row.rowType === 'group' && row.group">
                <td colspan="6">
                  <button
                    type="button"
                    class="mb-group-toggle"
                    :aria-expanded="isGroupExpanded(row.group.id)"
                    @click="toggleGroup(row.group.id)"
                  >
                    <span
                      class="mb-group-chevron i-carbon-chevron-right size-3"
                      aria-hidden="true"
                    />
                    <span>{{ row.group.name }}</span>
                    <span class="mb-count">
                      {{ t('home.groupBrowserCount', { count: row.group.browserCount }) }}
                    </span>
                  </button>
                </td>
              </template>

              <template v-else-if="row.browser">
                <td>
                  <input
                    type="checkbox"
                    :data-testid="`browser-select-${row.browser.id}`"
                    :aria-label="t('home.batch.selectRow', { name: row.browser.name })"
                    :checked="isSelected(row.browser.id)"
                    @change="toggleSelected(row.browser.id, ($event.target as HTMLInputElement).checked)"
                  >
                </td>
                <td :style="{ paddingLeft: `${16 + row.depth * 20}px` }">
                  <div class="flex min-w-0 items-center gap-2.5">
                    <span class="mb-avatar-chip" aria-hidden="true">{{ nameInitial(row.browser.name) }}</span>
                    <div class="min-w-0">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <p class="min-w-0 break-words font-medium text-panel-text">
                          {{ row.browser.name }}
                        </p>
                        <span
                          v-if="row.browser.isPool"
                          class="mb-tag"
                          :title="t('home.poolBadgeHint')"
                        >
                          {{ t('home.poolBadge') }}
                        </span>
                        <span
                          v-else-if="row.browser.accessRole === 'shared'"
                          class="mb-tag"
                          :title="t('home.sharedBadgeHint')"
                        >
                          {{ t('home.sharedBadge') }}
                        </span>
                        <span
                          v-else-if="row.browser.accessRole === 'owner'"
                          class="mb-tag"
                        >
                          {{ t('home.ownerBadge') }}
                        </span>
                      </div>
                      <p
                        v-if="truncateNotes(row.browser.notes)"
                        class="mt-0.5 truncate text-xs text-panel-muted"
                        :title="row.browser.notes ?? undefined"
                      >
                        {{ truncateNotes(row.browser.notes) }}
                      </p>
                    </div>
                  </div>
                </td>
                <td class="font-mono text-[11px] text-panel-muted">
                  <span :title="row.browser.id">{{ row.browser.id.slice(0, 8) }}…</span>
                </td>
                <td>
                  <div v-if="row.browser.tags.length" class="flex flex-wrap gap-1">
                    <span
                      v-for="tag in row.browser.tags"
                      :key="tag.id"
                      class="mb-tag"
                      :style="tagChipStyle(tag.color)"
                    >
                      <span class="mb-tag-dot" aria-hidden="true" />
                      {{ tag.label }}
                    </span>
                  </div>
                  <span v-else class="text-xs text-panel-muted">—</span>
                </td>
                <td>
                  <div class="flex flex-col items-start gap-1">
                    <span
                      class="mb-status"
                      :class="primaryStatusView(row.browser).className"
                      :data-testid="`browser-sync-status-${row.browser.id}`"
                    >
                      <span class="mb-status-dot" aria-hidden="true" />
                      {{ primaryStatusView(row.browser).label }}
                    </span>
                    <!-- 锁被其他设备接管：独立徽标（比塞进副标题更醒目，且稳定可达） -->
                    <span
                      v-if="store.instanceForBrowser(row.browser.id)?.lockLost"
                      class="mb-status mb-status--error"
                      :title="t('sync.lockLostHint')"
                      data-testid="lock-lost-badge"
                    >
                      <span class="mb-status-dot" aria-hidden="true" />
                      {{ t('sync.lockLostBadge') }}
                    </span>
                    <span class="text-[11px] leading-snug text-panel-muted">
                      {{ store.syncStatusLoading[row.browser.id]
                        ? t('home.loadingSyncStatus')
                        : primaryStatusView(row.browser).detail }}
                    </span>
                  </div>
                </td>
                <td>
                  <div class="flex items-center justify-end gap-1.5">
                    <template v-if="store.instanceForBrowser(row.browser.id)">
                      <button
                        v-if="store.instanceForBrowser(row.browser.id)!.status === 'error'"
                        type="button"
                        class="mb-btn mb-btn--sm"
                        :disabled="store.isStopping(store.instanceForBrowser(row.browser.id)!.instanceId)"
                        @click="stopSafely(store.instanceForBrowser(row.browser.id)!.instanceId)"
                      >
                        <span class="i-carbon-renew size-3.5" aria-hidden="true" />
                        {{ t('home.retrySync') }}
                      </button>
                      <button
                        v-else
                        type="button"
                        data-testid="browser-stop-button"
                        class="mb-btn mb-btn--sm mb-btn--danger"
                        :disabled="store.isSyncing(store.instanceForBrowser(row.browser.id)!)
                          || store.instanceForBrowser(row.browser.id)!.status === 'starting'"
                        @click="stopSafely(store.instanceForBrowser(row.browser.id)!.instanceId)"
                      >
                        <span class="i-carbon-stop size-3.5" aria-hidden="true" />
                        {{
                          store.isSyncing(store.instanceForBrowser(row.browser.id)!)
                            ? t('home.syncing')
                            : store.instanceForBrowser(row.browser.id)!.status === 'starting'
                              ? t('home.starting')
                              : t('home.stop')
                        }}
                      </button>
                    </template>
                    <button
                      v-else
                      type="button"
                      data-testid="browser-start-button"
                      class="mb-btn mb-btn--primary mb-btn--sm"
                      :disabled="store.isLaunching(row.browser.id)"
                      @click="launchSafely(row.browser.id)"
                    >
                      <span class="i-carbon-play size-3.5" aria-hidden="true" />
                      {{ store.isLaunching(row.browser.id) ? t('home.starting') : t('home.start') }}
                    </button>
                    <button
                      type="button"
                      class="mb-icon-btn mb-icon-btn--sm"
                      data-testid="browser-more-actions"
                      :title="t('home.moreActions')"
                      :aria-label="t('home.moreActions')"
                      @click="openActions(row.browser)"
                    >
                      <span class="i-carbon-overflow-menu-vertical size-4" aria-hidden="true" />
                    </button>
                  </div>
                </td>
              </template>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-else-if="!store.refreshing" class="mb-empty">
        <template v-if="hasActiveFilter">
          <span class="mb-empty-icon" aria-hidden="true">
            <span class="i-carbon-search size-5" />
          </span>
          <h3 class="mb-empty-title">
            {{ t('home.noBrowsersMatchFilter') }}
          </h3>
          <button type="button" class="mb-btn mb-btn--sm mb-empty-action" @click="clearFilters">
            {{ t('home.clearFilters') }}
          </button>
        </template>
        <template v-else>
          <span class="mb-empty-icon" aria-hidden="true">
            <span class="i-carbon-catalog size-5" />
          </span>
          <h3 class="mb-empty-title">
            {{ t('home.emptyTitle') }}
          </h3>
          <p class="mb-empty-body">
            {{ t('home.emptyBody') }}
          </p>
          <button type="button" class="mb-btn mb-btn--primary mb-empty-action" @click="openCreateDialog">
            <span class="i-carbon-add size-4" aria-hidden="true" />
            {{ t('home.create') }}
          </button>
        </template>
      </div>
      <div
        v-else
        class="mb-loading-skeleton"
        role="status"
        aria-live="polite"
        aria-busy="true"
        data-testid="browser-list-skeleton"
      >
        <table class="mb-table" aria-hidden="true">
          <colgroup>
            <col style="width: 44px">
            <col style="width: 32%">
            <col style="width: 92px">
            <col>
            <col style="width: 148px">
            <col style="width: 208px">
          </colgroup>
          <tbody>
            <tr v-for="n in 3" :key="n" class="mb-skeleton-row">
              <td><span class="mb-skeleton mb-skeleton--check" /></td>
              <td><span class="mb-skeleton mb-skeleton--title" /></td>
              <td><span class="mb-skeleton mb-skeleton--sm" /></td>
              <td><span class="mb-skeleton mb-skeleton--md" /></td>
              <td><span class="mb-skeleton mb-skeleton--pill" /></td>
              <td><span class="mb-skeleton mb-skeleton--action" /></td>
            </tr>
          </tbody>
        </table>
        <span class="mb-visually-hidden">{{ t('home.loadingBrowsers') }}</span>
      </div>
      </div>
    </section>

    <section class="mb-card">
      <div class="mb-card-head">
        <div>
          <div class="flex items-center gap-2">
            <h2 class="mb-card-title">
              {{ t('home.runningInstances') }}
            </h2>
            <span class="mb-count">{{ store.runningInstances.length }}</span>
          </div>
          <p class="mb-card-sub">
            {{ t('home.instancesHint') }}
          </p>
        </div>
      </div>
      <div class="mb-card-body">
      <div v-if="store.runningInstances.length" class="mb-instance-list">
        <div
          v-for="inst in store.runningInstances"
          :key="inst.instanceId"
          class="mb-instance"
        >
          <div class="mb-instance-main">
            <span
              class="mb-status shrink-0"
              :class="statusBadgeClass(inst.status)"
              :title="store.instanceStatusLabel(inst)"
            >
              <span class="mb-status-dot" aria-hidden="true" />
              {{ store.instanceStatusLabel(inst) }}
            </span>
            <span
              v-if="inst.skipUploadOnStop"
              class="mb-tag shrink-0"
              :title="t('home.startNoUpload')"
            >
              {{ t('home.localOnly') }}
            </span>
            <div class="min-w-0">
              <span class="block truncate font-mono text-xs text-panel-muted" :title="inst.browserId">
                {{ inst.browserId }}
              </span>
              <p v-if="inst.error" class="text-xs text-panel-danger">
                {{ store.formatSyncFailure(inst) }}
              </p>
            </div>
          </div>
          <div class="mb-instance-actions">
            <button
              v-if="inst.status === 'error'"
              type="button"
              class="mb-btn mb-btn--sm"
              :disabled="store.isStopping(inst.instanceId)"
              @click="stopSafely(inst.instanceId)"
            >
              {{ t('home.retrySync') }}
            </button>
            <button
              v-if="inst.status === 'running' || inst.status === 'error' || store.isSyncing(inst)"
              type="button"
              class="mb-btn mb-btn--sm mb-btn--danger"
              data-testid="instance-skip-sync-button"
              :disabled="store.isSkippingSync(inst.instanceId) || inst.skipUploadOnStop"
              :title="inst.skipUploadOnStop ? t('home.startNoUpload') : t('home.skipSync')"
              @click="askSkipSync(inst.instanceId)"
            >
              {{ t('home.skipSync') }}
            </button>
            <button
              v-if="inst.status !== 'error'"
              type="button"
              class="mb-btn mb-btn--sm mb-btn--danger"
              :disabled="store.isSyncing(inst)"
              @click="stopSafely(inst.instanceId)"
            >
              {{ store.isSyncing(inst) ? t('home.syncing') : t('home.stop') }}
            </button>
          </div>
        </div>
      </div>
      <p v-else class="text-sm text-panel-muted">
        {{ t('home.noInstances') }}
      </p>
      </div>
    </section>

    <BrowserDialog
      v-model:visible="dialogVisible"
      :mode="dialogMode"
      :browser-id="dialogBrowser?.id"
      :browser-name="dialogBrowser?.name"
      :disabled="dialogBrowser
        ? !!store.instanceForBrowser(dialogBrowser.id) || !dialogBrowser.capabilities.manage
        : false"
      @saved="onDialogSaved"
    />

    <BrowserSharingDialog
      v-model:visible="sharingVisible"
      :browser="sharingBrowser"
    />

    <BrowserExtensionsDialog
      v-model:visible="extensionsVisible"
      :browser="extensionsBrowser"
    />

    <BrowserMessageDialog
      v-model:visible="messageVisible"
      :browser="messageBrowser"
      @sent="onMessageSent"
    />

    <BrowserPackageExportDialog
      v-if="packageExportBrowser"
      v-model:visible="packageExportVisible"
      :browser-id="packageExportBrowser.id"
      :browser-name="packageExportBrowser.name"
    />

    <BrowserCloneDialog
      v-if="cloneBrowser"
      v-model:visible="cloneVisible"
      :browser-id="cloneBrowser.id"
      :browser-name="cloneBrowser.name"
      @cloned="onCloned"
    />

    <BrowserMoreActionsDialog
      v-model:visible="actionsVisible"
      :title="t('home.actionsTitle', { name: actionsBrowser?.name ?? '' })"
      :hint="t('home.actionsHint')"
      :actions="actionsBrowser ? moreActionsFor(actionsBrowser) : []"
      @select="runMoreAction"
    />

    <ConfirmDialog
      v-model:visible="confirmVisible"
      :title="confirmTitle"
      :body="confirmBody"
      :confirm-label="confirmLabel"
      :danger="confirmDanger"
      @confirm="runConfirm"
    />

    <div
      v-if="precheckVisible"
      class="mb-overlay"
      @click.self="closePrecheck"
    >
      <div
        ref="precheckRoot"
        class="mb-modal mb-modal--content"
        role="dialog"
        aria-modal="true"
        :aria-label="t('home.precheckTitle', { name: precheckBrowser?.name ?? '' })"
        data-testid="precheck-dialog"
      >
        <header class="mb-modal-head">
          <div class="mb-modal-head-main">
            <h2 class="mb-modal-title">
              {{ t('home.precheckTitle', { name: precheckBrowser?.name ?? '' }) }}
            </h2>
            <p class="mb-modal-sub" :title="precheckResult?.advisory">
              {{ precheckResult ? precheckAdvisory(precheckResult) : t('home.precheckAdvisory') }}
            </p>
          </div>
          <span
            v-if="precheckResult"
            class="mb-status shrink-0"
            :class="precheckResult.ok ? 'mb-status--running' : 'mb-status--error'"
          >
            <span class="mb-status-dot" aria-hidden="true" />
            {{ precheckResult.ok ? t('home.precheckPass') : t('home.precheckFail') }}
          </span>
          <span
            v-else-if="!precheckError"
            class="shrink-0 text-panel-muted text-xs"
          >
            {{ t('home.prechecking') }}
          </span>
          <button
            type="button"
            class="mb-icon-btn mb-icon-btn--sm"
            :aria-label="t('home.precheckClose')"
            :title="t('home.precheckClose')"
            @click="closePrecheck"
          >
            <i class="i-carbon-close" aria-hidden="true" />
          </button>
        </header>

        <div class="mb-modal-body">
          <div class="mb-form">
            <div v-if="precheckError" class="mb-alert mb-alert--danger" role="alert" data-testid="precheck-error">
              <p>{{ precheckError }}</p>
              <button
                v-if="precheckBrowser"
                type="button"
                class="mb-btn mb-btn--sm mt-2"
                @click="runPrecheck(precheckBrowser)"
              >
                {{ t('home.precheckRetry') }}
              </button>
            </div>

            <div v-else-if="!precheckResult" class="mb-empty" role="status">
              <span class="mb-empty-icon">
                <i class="i-carbon-renew animate-spin" aria-hidden="true" />
              </span>
              <p class="mb-empty-title">
                {{ t('home.prechecking') }}
              </p>
            </div>

            <ul v-if="precheckResult" class="mb-check-list">
              <li v-if="lockStatusView" class="mb-check">
                <div class="mb-check-head">
                  <span
                    class="mb-check-status"
                    :class="lockStatusView.locked ? 'mb-check-status--warn' : 'mb-check-status--ok'"
                  >
                    {{ lockStatusView.locked ? t('home.precheckStatusWarn') : t('home.precheckStatusOk') }}
                  </span>
                  <span class="mb-check-id">{{ t('home.precheckCloudLock') }}</span>
                </div>
                <p class="mb-check-msg">
                  {{ lockStatusView.locked
                    ? t('home.precheckLockHeld', { holder: lockStatusView.holderInstanceId ?? '' })
                    : t('home.precheckLockFree') }}
                </p>
                <button
                  v-if="lockStatusView.locked && store.takeoverStatus === 'idle'"
                  class="mb-btn mb-btn--sm mt-2"
                  data-testid="precheck-takeover-button"
                  @click="requestTakeoverFromPrecheck"
                >
                  {{ t('sync.takeoverRequest') }}
                </button>
              </li>
              <li
                v-for="check in precheckResult.checks"
                :key="check.id"
                class="mb-check"
              >
                <div class="mb-check-head">
                  <span
                    class="mb-check-status"
                    :class="check.ok
                      ? 'mb-check-status--ok'
                      : check.severity === 'warn'
                        ? 'mb-check-status--warn'
                        : 'mb-check-status--fail'"
                  >
                    {{ check.ok
                      ? t('home.precheckStatusOk')
                      : check.severity === 'warn'
                        ? t('home.precheckStatusWarn')
                        : t('home.precheckStatusFail') }}
                  </span>
                  <span class="mb-check-id">{{ check.id }}</span>
                </div>
                <p class="mb-check-msg" :title="check.message">
                  {{ precheckMessage(check) }}
                </p>
              </li>
            </ul>
          </div>
        </div>

        <footer class="mb-modal-foot justify-end">
          <button
            v-if="precheckBrowser && !store.instanceForBrowser(precheckBrowser.id)"
            type="button"
            class="mb-btn mb-btn--sm"
            :disabled="store.isLaunching(precheckBrowser.id)"
            :title="t('home.startNoUploadTitle')"
            data-testid="precheck-start-no-upload-button"
            @click="startNoUploadFromPrecheck"
          >
            {{ t('home.startNoUpload') }}
          </button>
          <button
            type="button"
            class="mb-btn"
            @click="closePrecheck"
          >
            {{ t('home.precheckClose') }}
          </button>
        </footer>
      </div>
    </div>

    <!-- 同步冲突三选 -->
    <SyncConflictDialog
      :visible="!!store.syncConflict"
      :browser-name="store.syncConflict?.browserName ?? ''"
      :local-version="store.syncConflict?.localVersion ?? null"
      :head-version="store.syncConflict?.headVersion ?? ''"
      :changed-files="store.syncConflict?.changedFiles ?? 0"
      :upload-bytes="store.syncConflict?.uploadBytes ?? 0"
      :busy="store.resolvingConflict"
      @update:visible="onConflictDialogVisible"
      @choice="store.resolveSyncConflict"
    />
  </div>
</template>
