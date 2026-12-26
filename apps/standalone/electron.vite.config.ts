import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

/**
 * ADR-022：单 Browser 独立应用壳。
 * 只构建 main；没有 renderer / preload。许可公钥在构建时注入。
 */
export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    define: {
      __MB_PACKAGE_LICENSE_PUBLIC_KEY__: JSON.stringify(process.env.MB_PACKAGE_LICENSE_PUBLIC_KEY ?? ''),
      // 许可服务 origin 与公钥同样在构建期注入；打包后运行时不接受环境变量覆盖
      __MB_PACKAGE_LICENSE_SERVER_ORIGIN__: JSON.stringify(process.env.MB_PACKAGE_LICENSE_SERVER_ORIGIN ?? ''),
    },
  },
})