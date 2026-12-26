<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { useRenderIcon } from "@/components/ReIcon/src/hooks";
import {
  DOWNLOAD_OPTIONS,
  detectDownloadPlatform,
  releaseAssetUrl,
  releasePageUrl,
  type DownloadPlatform
} from "@/utils/client-download";

import AppleFill from "~icons/ri/apple-fill";
import WindowsFill from "~icons/ri/windows-fill";
import UbuntuFill from "~icons/ri/ubuntu-fill";
import Download2Line from "~icons/ri/download-2-line";

defineOptions({
  name: "ClientDownloads"
});

const props = defineProps<{
  /** 已校验的 `owner/name` */
  repo: string;
}>();

const { t } = useI18n();

const downloadIcon = useRenderIcon(Download2Line);

const PLATFORM_ICONS: Record<DownloadPlatform, unknown> = {
  macos: AppleFill,
  windows: WindowsFill,
  linux: UbuntuFill
};

const detected = detectDownloadPlatform(
  navigator.userAgent,
  (navigator as Navigator & { userAgentData?: { platform?: string } })
    .userAgentData?.platform
);

// 每个平台第一个文件是主按钮，其余（Linux 的 .deb）作为次要链接
const cards = computed(() =>
  DOWNLOAD_OPTIONS.map(option => {
    const [primary, ...others] = option.assets.map(asset => ({
      key: asset.fileName,
      label: t(`shell.login.download.${asset.labelKey}`),
      href: releaseAssetUrl(props.repo, asset.fileName)
    }));
    return {
      platform: option.platform,
      icon: PLATFORM_ICONS[option.platform],
      recommended: option.platform === detected,
      primary,
      others
    };
  })
);
</script>

<template>
  <section class="dl" data-testid="login-downloads">
    <header class="dl__head">
      <h2 class="dl__title">{{ t("shell.login.download.title") }}</h2>
      <p class="dl__sub">{{ t("shell.login.download.subtitle") }}</p>
    </header>

    <div class="dl__grid">
      <el-card
        v-for="card in cards"
        shadow="never"
        :key="card.platform"
        class="dl-card"
        :class="[
          `dl-card--${card.platform}`,
          { 'dl-card--recommended': card.recommended }
        ]"
        :data-testid="`login-download-${card.platform}`"
      >
        <span class="dl-card__icon">
          <component :is="card.icon" />
        </span>
        <h3 class="dl-card__name">
          {{ t(`shell.login.download.platform.${card.platform}`) }}
        </h3>
        <p class="dl-card__arch">
          {{ t(`shell.login.download.arch.${card.platform}`) }}
          <el-tag
            v-if="card.recommended"
            size="small"
            round
            class="ml-1"
            data-testid="login-download-recommended"
          >
            {{ t("shell.login.download.recommended") }}
          </el-tag>
        </p>
        <el-button
          tag="a"
          :href="card.primary.href"
          :type="card.recommended ? 'primary' : 'default'"
          :icon="downloadIcon"
          class="dl-card__btn"
        >
          {{ card.primary.label }}
        </el-button>
        <div class="dl-card__others">
          <a
            v-for="asset in card.others"
            :key="asset.key"
            :href="asset.href"
            class="dl-card__link"
          >
            {{ asset.label }}
          </a>
        </div>
      </el-card>
    </div>

    <footer class="dl__foot">
      <p>{{ t("shell.login.download.unsignedNote") }}</p>
      <a
        :href="releasePageUrl(repo)"
        target="_blank"
        rel="noopener noreferrer"
        class="dl__all"
      >
        {{ t("shell.login.download.allReleases") }}
      </a>
    </footer>
  </section>
</template>

<style scoped>
.dl {
  width: 100%;
}

.dl__head {
  margin-bottom: 20px;
  text-align: center;
}

.dl__title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.dl__sub {
  margin: 6px 0 0;
  font-size: 13px;
  color: var(--el-text-color-secondary);
}

.dl__grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
}

.dl-card {
  --el-card-padding: 24px 20px 18px;

  border-radius: 12px;
}

.dl-card :deep(.el-card__body) {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
}

.dl-card--recommended {
  border-color: var(--el-color-primary-light-5);
}

.dl-card__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 48px;
  height: 48px;
  font-size: 26px;
  color: var(--el-text-color-regular);
  background: var(--el-fill-color-light);
  border-radius: 12px;
}

.dl-card--recommended .dl-card__icon {
  color: var(--el-color-primary);
  background: var(--el-color-primary-light-9);
}

.dl-card__name {
  margin: 14px 0 4px;
  font-size: 16px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.dl-card__arch {
  display: flex;
  align-items: center;
  min-height: 22px;
  margin: 0 0 16px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.dl-card__btn {
  width: 100%;
  text-decoration: none;
}

/* 次要文件（Linux .deb）放在按钮下方；没有时也占同样高度，三张卡片等高 */
.dl-card__others {
  min-height: 20px;
  margin-top: 10px;
  font-size: 12px;
  line-height: 20px;
}

.dl-card__link {
  color: var(--el-text-color-secondary);
  text-decoration: none;
}

.dl-card__link:hover {
  color: var(--el-color-primary);
}

.dl__foot {
  margin-top: 16px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--el-text-color-secondary);
  text-align: center;
}

.dl__foot p {
  margin: 0 0 4px;
}

.dl__all {
  color: var(--el-color-primary);
  text-decoration: none;
}

.dl__all:hover {
  text-decoration: underline;
}

@media (width <= 760px) {
  .dl__grid {
    grid-template-columns: 1fr;
  }
}
</style>
