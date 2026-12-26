import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vitest/config'

/**
 * admin 只跑「不挂载组件」的单元测试：store 状态流转、token/权限工具、路由守卫判定。
 * 故意不引入 vite.config.ts 里那套插件链（unplugin-icons / tailwind / cdn-import），
 * 因为测试不 import .vue 文件；需要渲染的场景交给 Desktop E2E 与人工评审。
 */
export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'happy-dom',
  },
})
