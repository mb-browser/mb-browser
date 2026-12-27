// ADR-025：把服务端打成单个 ESM 文件，两套迁移 SQL 复制到 dist/migrations{,-pg}（main.ts 优先读这里）。
import { cpSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
rmSync('dist', { recursive: true, force: true })
await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/main.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  // 打包后的 ESM 里没有 require；部分依赖用到时由这段垫片提供
  banner: { js: 'import { createRequire as __mbCreateRequire } from \'node:module\'; const require = __mbCreateRequire(import.meta.url);' },
})
const apiDir = dirname(require.resolve('@mb-browser/api/package.json'))
for (const dir of ['migrations', 'migrations-pg'])
  cpSync(join(apiDir, dir), `dist/${dir}`, { recursive: true, filter: src => !src.endsWith('README.md') })
console.log('built dist/main.js')
