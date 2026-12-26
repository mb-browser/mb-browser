import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'
import { expect, test, _electron as electron } from '@playwright/test'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
/** 只有系统语言是 en 时旧默认 zh 才有歧义；用 --lang 固定渲染进程语言。 */
const SYSTEM_EN_ARGS = ['.', '--lang=en-US']

function launchElectron(settingsPath: string, extraArgs: string[] = ['.']) {
  return electron.launch({
    executablePath: electronPath as unknown as string,
    args: extraArgs,
    cwd: desktopRoot,
    env: {
      ...process.env,
      MB_BROWSER_SETTINGS_PATH: settingsPath,
      // 与 helpers/electron-app.ts 一致：支持矩阵外的开发机（如 Intel Mac / Windows ARM64 / Debian）放行平台守卫
      MB_BROWSER_E2E: '1',
      MB_BROWSER_E2E_ALLOW_UNSUPPORTED_PLATFORM: '1',
    },
  })
}

async function waitForRendererPage(app: Awaited<ReturnType<typeof electron.launch>>) {
  await expect.poll(
    () => app.windows().some(page => page.url().includes('/out/renderer/index.html')),
    { timeout: 30_000 },
  ).toBe(true)
  return app.windows().find(page => page.url().includes('/out/renderer/index.html'))!
}

async function launchWithLocale(locale: 'zh' | 'en') {
  const dir = await mkdtemp(join(tmpdir(), `mb-i18n-${locale}-`))
  const settingsPath = join(dir, 'settings.json')
  await writeFile(settingsPath, JSON.stringify({
    apiBaseUrl: 'https://mb-browser-api.example.invalid',
    locale,
  }), 'utf8')

  const app = await launchElectron(settingsPath)
  return { app, dir }
}

async function launchLegacyZh() {
  const dir = await mkdtemp(join(tmpdir(), 'mb-i18n-legacy-'))
  const settingsPath = join(dir, 'settings.json')
  await writeFile(settingsPath, JSON.stringify({
    apiBaseUrl: 'https://mb-browser-api.example.invalid',
    locale: 'zh',
  }), 'utf8')
  const app = await launchElectron(settingsPath, SYSTEM_EN_ARGS)
  return { app, dir, settingsPath }
}

test.describe('desktop i18n', () => {
  test('main menu and document lang follow settings.locale', async () => {
    test.setTimeout(120_000)

    for (const locale of ['zh', 'en'] as const) {
      const { app, dir } = await launchWithLocale(locale)
      try {
        await expect.poll(
          () => app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.items.map(item => item.label) ?? []),
          { timeout: 30_000 },
        ).toContain(locale === 'zh' ? '文件' : 'File')

        const page = await waitForRendererPage(app)
        await expect(page.locator('html')).toHaveAttribute('lang', locale === 'zh' ? 'zh-CN' : 'en')
      }
      finally {
        await app.close().catch(() => {})
        await rm(dir, { recursive: true, force: true })
      }
    }
  })

  test('legacy zh without localeSource prompts and follows system', async () => {
    test.setTimeout(180_000)
    const { app, dir, settingsPath } = await launchLegacyZh()

    try {
      const page = await waitForRendererPage(app)
      const prompt = page.getByTestId('legacy-locale-prompt')
      await expect(prompt).toBeVisible({ timeout: 30_000 })
      await page.getByTestId('legacy-locale-follow').click()

      await expect(page.locator('html')).toHaveAttribute('lang', 'en')
      await expect.poll(async () => {
        const saved = JSON.parse(await readFile(settingsPath, 'utf8')) as {
          locale?: string
          localeSource?: string
        }
        return `${saved.locale}:${saved.localeSource}`
      }, { timeout: 10_000 }).toBe('en:system')
    }
    finally {
      await app.close().catch(() => {})
    }

    // 重启后标记已存在：提示不再出现。
    const relaunched = await launchElectron(settingsPath, SYSTEM_EN_ARGS)
    try {
      const page = await waitForRendererPage(relaunched)
      await page.waitForTimeout(2_000)
      await expect(page.getByTestId('legacy-locale-prompt')).toHaveCount(0)
    }
    finally {
      await relaunched.close().catch(() => {})
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('legacy zh can keep Chinese and mark it as a user choice', async () => {
    test.setTimeout(180_000)
    const { app, dir, settingsPath } = await launchLegacyZh()

    try {
      const page = await waitForRendererPage(app)
      await expect(page.getByTestId('legacy-locale-prompt')).toBeVisible({ timeout: 30_000 })
      await page.getByTestId('legacy-locale-keep').click()

      await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
      await expect.poll(async () => {
        const saved = JSON.parse(await readFile(settingsPath, 'utf8')) as {
          locale?: string
          localeSource?: string
        }
        return `${saved.locale}:${saved.localeSource}`
      }, { timeout: 10_000 }).toBe('zh:user')
    }
    finally {
      await app.close().catch(() => {})
      await rm(dir, { recursive: true, force: true })
    }
  })
})