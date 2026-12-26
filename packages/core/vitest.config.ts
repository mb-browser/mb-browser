import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    setupFiles: ['src/test/vitest-setup.ts'],
    // 原子写带 fsync + rename 重试，打包/启动用例在 Windows(NTFS) 上单例会超过默认 5s：
    // 这些用例本来就要写真实文件，给 30s 才不会把「盘慢」当成「代码错」
    testTimeout: 30_000,
  },
})
