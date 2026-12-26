<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  GeoLookupTemplate,
  BrowserConfigPublic,
  BrowserConfigAuditEntry,
  BrowserGeoMode,
  UpdateBrowserConfigInput,
} from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { formatDate } from '@/utils/format-date'
import { ElMessage } from 'element-plus'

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

const activeTab = ref('config')
const { t, te, locale } = useI18n()
const apiErrorMessage = useApiErrorMessage()
const loading = ref(false)
const saving = ref(false)
const auditLoading = ref(false)
const loadedConfig = ref<BrowserConfigPublic | null>(null)
const auditEntries = ref<BrowserConfigAuditEntry[]>([])
const geoTemplates = ref<GeoLookupTemplate[]>([])

const form = reactive({
  userAgent: '',
  fingerprintSeed: '',
  proxyServer: '',
  proxyUsername: '',
  proxyBypass: '',
  proxyPassword: '',
  clearProxyPassword: false,
  geoMode: 'auto_lookup' as BrowserGeoMode,
  timezone: '',
  locale: '',
  geoLookupTemplateId: null as string | null,
  humanize: false,
  viewportWidth: '',
  viewportHeight: '',
})

/** 审计 changedFields 的键 -> 现有字段文案键（缺省直接复用同名字段） */
const AUDIT_FIELD_KEYS: Record<string, string> = {
  proxyProfileId: 'proxyProfile',
  geoLookupTemplateId: 'lookupTemplate',
}

function changedFieldsLabel(fields: string[]): string {
  if (!fields.length)
    return t('mbbrowser.common.emDash')
  return fields.map((field) => {
    const key = `mbbrowser.browserDialog.fields.${AUDIT_FIELD_KEYS[field] ?? field}`
    return te(key) ? t(key) : field
  }).join(', ')
}

function formatDateTime(value: string | null | undefined): string {
  return formatDate(value, locale.value, t('mbbrowser.common.emDash'))
}

function applyConfig(config: BrowserConfigPublic) {
  loadedConfig.value = config
  form.userAgent = config.userAgent ?? ''
  form.fingerprintSeed = config.fingerprintSeed ?? ''
  form.proxyServer = config.proxy.server ?? ''
  form.proxyUsername = config.proxy.username ?? ''
  form.proxyBypass = config.proxy.bypass ?? ''
  form.proxyPassword = ''
  form.clearProxyPassword = false
  form.geoMode = config.geoMode
  form.timezone = config.timezone ?? ''
  form.locale = config.locale ?? ''
  form.geoLookupTemplateId = config.geoLookupTemplateId
  form.humanize = config.humanize
  form.viewportWidth = config.viewport ? String(config.viewport.width) : ''
  form.viewportHeight = config.viewport ? String(config.viewport.height) : ''
}

async function loadData() {
  loading.value = true
  auditLoading.value = true
  try {
    const api = await getMbApi()
    const [config, audit, templates] = await Promise.all([
      api.getBrowserConfig(props.browserId),
      api.listBrowserConfigAudit(props.browserId, 100),
      api.listAdminGeoLookupTemplates(),
    ])
    applyConfig(config)
    auditEntries.value = audit
    geoTemplates.value = templates
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.browserDialog.loadFailed'))
  }
  finally {
    loading.value = false
    auditLoading.value = false
  }
}

async function saveConfig() {
  saving.value = true
  try {
    const viewportWidth = Number.parseInt(form.viewportWidth, 10)
    const viewportHeight = Number.parseInt(form.viewportHeight, 10)
    const viewport = Number.isFinite(viewportWidth) && Number.isFinite(viewportHeight)
      ? { width: viewportWidth, height: viewportHeight }
      : null

    const payload: UpdateBrowserConfigInput = {
      userAgent: form.userAgent.trim() || null,
      fingerprintSeed: form.fingerprintSeed.trim() || null,
      geoMode: form.geoMode,
      geoLookupTemplateId: form.geoLookupTemplateId,
      humanize: form.humanize,
      viewport,
      client: 'admin',
      proxy: {
        server: form.proxyServer.trim() || null,
        username: form.proxyUsername.trim() || null,
        bypass: form.proxyBypass.trim() || null,
        ...(form.clearProxyPassword
          ? { password: '' }
          : form.proxyPassword
            ? { password: form.proxyPassword }
            : {}),
      },
    }

    if (form.geoMode === 'manual') {
      payload.timezone = form.timezone.trim() || null
      payload.locale = form.locale.trim() || null
    }
    else if (form.geoMode === 'cloakbrowser_geoip') {
      payload.timezone = form.timezone.trim() || null
      payload.locale = form.locale.trim() || null
    }

    const api = await getMbApi()
    const updated = await api.updateBrowserConfig(props.browserId, payload)
    applyConfig(updated)
    auditEntries.value = await api.listBrowserConfigAudit(props.browserId, 100)
    ElMessage.success(t('mbbrowser.browserDialog.savedVersion', { version: updated.configVersion }))
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.browserDialog.saveFailed'))
  }
  finally {
    saving.value = false
  }
}

watch(
  () => props.visible,
  (open) => {
    if (open)
      void loadData()
  },
)
</script>

<template>
  <el-dialog
    v-model="dialogVisible"
    :title="t('mbbrowser.browserDialog.title', { name: browserName })"
    width="760px"
  >
    <el-tabs v-model="activeTab">
      <el-tab-pane :label="t('mbbrowser.browserDialog.tabs.config')" name="config">
        <div v-loading="loading">
          <el-form label-width="150px">
            <el-form-item :label="t('mbbrowser.browserDialog.fields.userAgent')">
              <el-input v-model="form.userAgent" />
            </el-form-item>
            <el-form-item :label="t('mbbrowser.browserDialog.fields.fingerprintSeed')">
              <el-input v-model="form.fingerprintSeed" />
            </el-form-item>
            <el-form-item :label="t('mbbrowser.browserDialog.fields.proxyServer')">
              <el-input v-model="form.proxyServer" :placeholder="t('mbbrowser.browserDialog.placeholders.proxyServer')" />
            </el-form-item>
            <el-form-item :label="t('mbbrowser.browserDialog.fields.proxyUsername')">
              <el-input v-model="form.proxyUsername" />
            </el-form-item>
            <el-form-item :label="t('mbbrowser.browserDialog.fields.proxyPassword')">
              <el-input
                v-model="form.proxyPassword"
                type="password"
                show-password
                :placeholder="loadedConfig?.proxy.hasPassword ? t('mbbrowser.browserDialog.placeholders.keepProxyPassword') : t('mbbrowser.browserDialog.placeholders.optional')"
                :disabled="form.clearProxyPassword"
              />
              <el-checkbox v-if="loadedConfig?.proxy.hasPassword" v-model="form.clearProxyPassword" class="mt-2">
                {{ t('mbbrowser.browserDialog.clearSavedPassword') }}
              </el-checkbox>
            </el-form-item>
            <el-form-item :label="t('mbbrowser.browserDialog.fields.proxyBypass')">
              <el-input v-model="form.proxyBypass" />
            </el-form-item>
            <el-form-item :label="t('mbbrowser.browserDialog.fields.geoMode')">
              <el-select v-model="form.geoMode" style="width: 240px">
                <el-option :label="t('mbbrowser.browserDialog.options.geoAutoLookup')" value="auto_lookup" />
                <el-option :label="t('mbbrowser.browserDialog.options.geoManual')" value="manual" />
                <el-option :label="t('mbbrowser.browserDialog.options.geoCloakbrowser')" value="cloakbrowser_geoip" />
              </el-select>
            </el-form-item>
            <el-form-item :label="t('mbbrowser.browserDialog.fields.lookupTemplate')">
              <el-select v-model="form.geoLookupTemplateId" clearable :placeholder="t('mbbrowser.browserDialog.placeholders.defaultTemplate')" style="width: 100%">
                <el-option
                  v-for="tpl in geoTemplates"
                  :key="tpl.id"
                  :label="`${tpl.name}${tpl.isDefault ? ` ${t('mbbrowser.browserDialog.defaultLabel')}` : ''}`"
                  :value="tpl.id"
                />
              </el-select>
            </el-form-item>
            <el-form-item v-if="form.geoMode === 'manual' || form.geoMode === 'cloakbrowser_geoip'" :label="t('mbbrowser.browserDialog.fields.timezone')">
              <el-input v-model="form.timezone" :placeholder="t('mbbrowser.browserDialog.placeholders.timezone')" :disabled="form.geoMode !== 'manual'" />
            </el-form-item>
            <el-form-item v-if="form.geoMode === 'manual' || form.geoMode === 'cloakbrowser_geoip'" :label="t('mbbrowser.browserDialog.fields.locale')">
              <el-input v-model="form.locale" :placeholder="t('mbbrowser.browserDialog.placeholders.locale')" />
            </el-form-item>
            <el-form-item :label="t('mbbrowser.browserDialog.fields.humanize')">
              <el-switch v-model="form.humanize" />
            </el-form-item>
            <el-form-item :label="t('mbbrowser.browserDialog.fields.viewport')">
              <div class="flex gap-2">
                <el-input v-model="form.viewportWidth" :placeholder="t('mbbrowser.common.width')" style="width: 120px" />
                <el-input v-model="form.viewportHeight" :placeholder="t('mbbrowser.common.height')" style="width: 120px" />
              </div>
            </el-form-item>
          </el-form>
          <div class="flex items-center justify-between">
            <span v-if="loadedConfig" class="text-xs text-gray-500">
              {{ t('mbbrowser.browserDialog.versionUpdated', { version: loadedConfig.configVersion, time: formatDateTime(loadedConfig.updatedAt) }) }}
            </span>
            <el-button type="primary" :loading="saving" @click="saveConfig">
              {{ t('mbbrowser.common.save') }}
            </el-button>
          </div>
        </div>
      </el-tab-pane>

      <el-tab-pane :label="t('mbbrowser.browserDialog.tabs.audit')" name="audit">
        <el-table v-loading="auditLoading" :data="auditEntries" stripe max-height="420">
          <el-table-column :label="t('mbbrowser.browserDialog.audit.time')" min-width="170">
            <template #default="{ row }">
              {{ formatDateTime(row.createdAt) }}
            </template>
          </el-table-column>
          <el-table-column prop="username" :label="t('mbbrowser.browserDialog.audit.user')" width="120" />
          <el-table-column prop="userId" :label="t('mbbrowser.browserDialog.audit.userId')" min-width="180">
            <template #default="{ row }">
              <span class="font-mono text-xs">{{ row.userId }}</span>
            </template>
          </el-table-column>
          <el-table-column :label="t('mbbrowser.browserDialog.audit.changed')" min-width="160">
            <template #default="{ row }">
              {{ changedFieldsLabel(row.changedFields) }}
            </template>
          </el-table-column>
          <el-table-column prop="client" :label="t('mbbrowser.browserDialog.audit.client')" width="90" />
          <el-table-column prop="instanceId" :label="t('mbbrowser.browserDialog.audit.instance')" min-width="160">
            <template #default="{ row }">
              <span class="font-mono text-xs">{{ row.instanceId ?? t('mbbrowser.common.emDash') }}</span>
            </template>
          </el-table-column>
        </el-table>
        <p v-if="!auditLoading && auditEntries.length === 0" class="mt-3 text-sm text-gray-500">
          {{ t('mbbrowser.browserDialog.audit.empty') }}
        </p>
      </el-tab-pane>
    </el-tabs>
  </el-dialog>
</template>
