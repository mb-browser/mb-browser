/**
 * 扫描 git 跟踪的文本文件，禁止 Cloudflare 账户 ID 与真实 workers.dev / pages.dev 子域入库。
 * 同时拦 64 位十六进制密钥、公网 IPv4 字面量与个人家目录路径（规则与豁免见 identifier-scan.ts）。
 * 用法：pnpm check:identifiers（CI 同样执行）。确需保留的行写 `identifier-scan:allow`。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { findIdentifierLeaks } from '../packages/wrangler-kit/src/identifier-scan.ts'

// 生成文件：wrangler types 会重写，无法加 allow 标记（其中的 hash 是 32 位十六进制）
const EXCLUDED = new Set(['apps/api/worker-configuration.d.ts', 'pnpm-lock.yaml'])
const BINARY_EXT = /\.(?:png|jpe?g|gif|ico|icns|webp|woff2?|ttf|zip|gz|tgz|wasm|pdf|exe|dll|node)$/i

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
  .split('\0')
  .filter(f => f && !EXCLUDED.has(f) && !BINARY_EXT.test(f))

const leaks = files.flatMap((file) => {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  }
  catch {
    return [] // 已在工作区删除但仍在索引里
  }
  if (text.includes('\0'))
    return []
  return findIdentifierLeaks(file, text)
})

if (leaks.length > 0) {
  for (const leak of leaks)
    console.error(`${leak.file}:${leak.line}  ${leak.kind}  ${leak.match}`)
  console.error(`\n✗ ${leaks.length} identifier(s) found. Replace with placeholders: <your-worker>.<your-subdomain>.workers.dev, CLOUDFLARE_ACCOUNT_ID, RFC 5737 addresses (192.0.2.x / 198.51.100.x / 203.0.113.x), <repo> — see docs/deployment.md. A line that must stay as is takes an \`identifier-scan:allow\` marker.`)
  process.exit(1)
}
console.log(`✓ No account identifiers, secrets, public addresses or personal paths in ${files.length} tracked files`)
