import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // renderer 的用例在文件头用 `// @vitest-environment happy-dom` 单独声明环境，
    // 其余（main 进程）跑默认 node 环境。
    include: ['src/**/*.test.ts'],
  },
})