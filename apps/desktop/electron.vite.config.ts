import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'
import AutoImport from 'unplugin-auto-import/vite'
import Components from 'unplugin-vue-components/vite'

/**
 * 打包时（CI 设置 MB_BROWSER_REQUIRE_API_BASE_URL=1）必须提供 VITE_API_BASE_URL，
 * 否则构建失败——避免产物静默回落到 http://127.0.0.1:8787。
 */
function assertApiBaseUrl(command: string, mode: string): void {
  if (command !== 'build' || process.env.MB_BROWSER_REQUIRE_API_BASE_URL !== '1')
    return
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  if (!env.VITE_API_BASE_URL?.trim())
    throw new Error('VITE_API_BASE_URL is required for packaged desktop builds (see apps/desktop/.env.production.example)')
}

export default defineConfig(({ command, mode }) => {
  assertApiBaseUrl(command, mode)
  return {
    main: {
      plugins: [externalizeDepsPlugin()],
      build: {
        rollupOptions: {
          output: {
            // 版本锁定必须在 cloakbrowser 加载前执行（库加载时读 CLOAKBROWSER_DOWNLOAD_URL）。
            // 内联进 index.js 会排在所有外部 import 之后；独立 chunk 则按 import 顺序先求值。
            manualChunks(id) {
              if (/[\\/]src[\\/]main[\\/](cloak-pin-env|binaries-lock)\.ts$/.test(id))
                return 'cloak-pin-env'
            },
          },
        },
      },
    },
    preload: {
      plugins: [externalizeDepsPlugin()],
      build: {
        rollupOptions: {
          output: {
            // sandbox 下 preload 不能是 ESM；输出 CommonJS（.cjs 避免 package type=module 的歧义）
            format: 'cjs',
            entryFileNames: 'index.cjs',
          },
        },
      },
    },
    renderer: {
      resolve: {
        alias: {
          '@renderer': resolve('src/renderer/src'),
        },
      },
      build: {
        rollupOptions: {
          external: ['@mb-browser/core'],
        },
      },
      plugins: [
        vue(),
        UnoCSS(),
        AutoImport({
          imports: ['vue', 'pinia', '@vueuse/core'],
          dirs: ['src/renderer/src/composables'],
          dts: 'src/auto-imports.d.ts',
        }),
        Components({
          dts: 'src/components.d.ts',
        }),
      ],
    },
  }
})
