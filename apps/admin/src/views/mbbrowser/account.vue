<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { OAuthProvider, UserIdentityPublic } from '@mb-browser/shared'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  getOAuthIdentitiesApi,
  getOAuthProvidersApi,
  oauthLinkCompleteApi,
  oauthLinkStartApi,
  unlinkOAuthIdentityApi,
} from '@/api/oauth'
import { useApiErrorMessage } from '@/utils/api-error'
import { formatDate } from '@/utils/format-date'
import {
  buildAdminRedirectUri,
  createPendingFlow,
  oauthErrorMessageKey,
  savePendingFlow,
  takeOAuthCallback,
} from '@/utils/oauth-flow'

defineOptions({ name: 'MbAccount' })

const { t, locale } = useI18n()
const apiErrorMessage = useApiErrorMessage()

const identities = ref<UserIdentityPublic[]>([])
const enabledProviders = ref<OAuthProvider[]>([])
const loading = ref(false)
const linking = ref(false)
const completing = ref(false)

const githubEnabled = computed(() => enabledProviders.value.includes('github'))
const githubLinked = computed(() => identities.value.some(item => item.provider === 'github'))

function providerLabel(provider: string): string {
  return provider === 'github' ? 'GitHub' : provider
}

function formatDateValue(value: string | null | undefined): string {
  return formatDate(value, locale.value, t('mbbrowser.common.emDash'))
}

async function fetchAll() {
  loading.value = true
  try {
    const [list, providers] = await Promise.all([
      getOAuthIdentitiesApi(),
      getOAuthProvidersApi(),
    ])
    identities.value = list
    enabledProviders.value = providers.providers.map(item => item.id)
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.account.loadFailed'))
  }
  finally {
    loading.value = false
  }
}

/** 发起绑定：拿到授权地址后整页跳转；回跳落回本页，由 completeLinkIfReturning 收尾。 */
async function startLink(provider: OAuthProvider) {
  linking.value = true
  try {
    const { flow, codeChallenge } = await createPendingFlow('link', provider)
    const { authorizeUrl } = await oauthLinkStartApi(provider, {
      client: 'admin',
      redirectUri: buildAdminRedirectUri(window.location.origin, import.meta.env.BASE_URL),
      state: flow.state,
      codeChallenge,
    })
    savePendingFlow(window.sessionStorage, flow)
    window.location.assign(authorizeUrl)
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.account.linkFailed'))
    linking.value = false
  }
}

async function completeLinkIfReturning() {
  const result = takeOAuthCallback(window.sessionStorage, 'link')
  if (!result)
    return
  if (result.kind === 'error') {
    ElMessage.error(t(oauthErrorMessageKey(result.code)))
    return
  }
  completing.value = true
  try {
    const { identity } = await oauthLinkCompleteApi({ code: result.code, codeVerifier: result.verifier })
    ElMessage.success(t('mbbrowser.account.linked', { login: identity.login ?? identity.providerUserId }))
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.account.linkFailed'))
  }
  finally {
    completing.value = false
  }
}

async function unlink(identity: UserIdentityPublic) {
  try {
    await ElMessageBox.confirm(
      t('mbbrowser.account.unlinkConfirm', {
        provider: providerLabel(identity.provider),
        login: identity.login ?? identity.providerUserId,
      }),
      t('mbbrowser.common.confirm'),
      { type: 'warning' },
    )
  }
  catch {
    // 已取消
    return
  }
  try {
    await unlinkOAuthIdentityApi(identity.provider)
    ElMessage.success(t('mbbrowser.account.unlinked'))
    await fetchAll()
  }
  catch (e) {
    // oauth_unlink_forbidden 等按错误码给出文案
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.saveFailed'))
  }
}

onMounted(async () => {
  await completeLinkIfReturning()
  await fetchAll()
})
</script>

<template>
  <div class="p-4">
    <div class="mb-4 flex items-center justify-between">
      <div>
        <h2 class="text-lg font-semibold">
          {{ t('mbbrowser.account.title') }}
        </h2>
        <p class="text-sm text-gray-500">
          {{ t('mbbrowser.account.description') }}
        </p>
      </div>
      <div class="flex gap-2">
        <el-button :loading="loading" @click="fetchAll">
          {{ t('mbbrowser.common.refresh') }}
        </el-button>
        <el-button
          v-if="githubEnabled && !githubLinked"
          type="primary"
          :loading="linking"
          data-testid="account-link-github"
          @click="startLink('github')"
        >
          {{ t('mbbrowser.account.linkGithub') }}
        </el-button>
      </div>
    </div>

    <el-alert
      v-if="completing"
      :title="t('mbbrowser.account.linking')"
      type="info"
      :closable="false"
      class="mb-4"
      show-icon
    />
    <el-alert
      v-if="!loading && !githubEnabled"
      :title="t('mbbrowser.account.providerDisabled')"
      type="info"
      :closable="false"
      class="mb-4"
      show-icon
      data-testid="account-oauth-disabled"
    />

    <h3 class="mb-2 text-base font-semibold">
      {{ t('mbbrowser.account.identities') }}
    </h3>
    <el-table
      v-loading="loading || completing"
      :data="identities"
      :empty-text="t('mbbrowser.account.noIdentities')"
      stripe
      border
      data-testid="account-identities"
    >
      <el-table-column :label="t('mbbrowser.account.table.provider')" width="120">
        <template #default="{ row }">
          {{ providerLabel((row as UserIdentityPublic).provider) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.account.table.login')" min-width="200">
        <template #default="{ row }">
          <div class="flex items-center gap-2">
            <img
              v-if="(row as UserIdentityPublic).avatarUrl"
              :src="(row as UserIdentityPublic).avatarUrl ?? undefined"
              :alt="(row as UserIdentityPublic).login ?? ''"
              class="h-6 w-6 rounded-full"
              referrerpolicy="no-referrer"
            >
            <span>{{ (row as UserIdentityPublic).login ?? (row as UserIdentityPublic).providerUserId }}</span>
          </div>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.account.table.linkedAt')" min-width="180">
        <template #default="{ row }">
          {{ formatDateValue((row as UserIdentityPublic).createdAt) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.account.table.lastLoginAt')" min-width="180">
        <template #default="{ row }">
          {{ formatDateValue((row as UserIdentityPublic).lastLoginAt) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.common.actions')" width="120" fixed="right">
        <template #default="{ row }">
          <el-button
            link
            type="danger"
            data-testid="account-unlink"
            @click="unlink(row as UserIdentityPublic)"
          >
            {{ t('mbbrowser.account.unlink') }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>
  </div>
</template>
