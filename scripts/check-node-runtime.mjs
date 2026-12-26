#!/usr/bin/env node
/**
 * Node 版本与 `node:sqlite` 可用性的启动前自检。
 *
 * `engines.node` 只是给安装器的软提示，而 Node 22.14 的 `node:sqlite` 对**编号占位符**
 * （`?1` / `?2`）的绑定是坏的 —— 表现是 API 测试里成片的 `column index out of range`，
 * 报错位置与真实原因（引擎版本）毫无关系。这里把两件事都提前到一行可读的结论：
 *   1. 当前版本是否满足 package.json 的 engines.node；
 *   2. 带编号占位符的 `stmt.all()` 探针能不能跑通。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
const declared = String(pkg.engines?.node ?? '')

function parse(version) {
  // engines 常常只写到 minor（`>=22.23`），缺的补 0 再比较
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(version).trim())
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null
}

function fail(lines) {
  console.error(lines.join('\n'))
  process.exit(1)
}

const floor = parse(declared.replace(/^>=\s*/, ''))
const current = parse(process.versions.node)
if (!floor)
  fail([`✗ package.json 的 engines.node "${declared}" 无法解析，请写成 ">=X.Y.Z"`])

if (current[0] < floor[0] || (current[0] === floor[0] && current[1] < floor[1])) {
  fail([
    `✗ Node ${process.versions.node} 低于 package.json 要求的 ${declared}`,
    '  这个下限不是随手写的：22.5–22.22 之间的部分 Node（如 22.14）绑定不了编号占位符',
    '  `?1` / `?2`，而 API 的 UPSERT 大量依赖它，测试会在 rate-limit / runtime-retention',
    '  等用例上报 column index out of range，与业务代码无关。',
    '  升级：nvm install 22.23（或 24 LTS）后 nvm use，再 pnpm install。',
  ])
}

let probeError = null
try {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE probe (a TEXT NOT NULL, b TEXT NOT NULL)')
    db.prepare('INSERT INTO probe (a, b) VALUES (?, ?)').run('x', 'y')
    // 关键是编号占位符 `?1` / `?2`：22.14 的 node:sqlite 对它一律抛
    // `column index out of range`，而普通 `?` 正常。业务 SQL 里大量用编号占位符
    // （同一条 UPSERT 里 `?2` 被引用多次），所以这里必须复现编号写法。
    const rows = db.prepare('SELECT a, b FROM probe WHERE a = ?1 AND b = ?2').all('x', 'y')
    if (rows.length !== 1)
      probeError = `编号占位符查询返回 ${rows.length} 行，期望 1 行`
  }
  finally {
    db.close()
  }
}
catch (error) {
  probeError = error?.message ?? String(error)
}

if (probeError) {
  fail([
    `✗ Node ${process.versions.node} 满足 ${declared}，但 node:sqlite 编号占位符探针失败：${probeError}`,
    '  22.5–22.22 之间的部分版本对 `?1` / `?2` 这类编号占位符绑定是坏的（普通 `?` 正常），',
    '  而 API 的 UPSERT 大量依赖编号占位符，测试会在业务断言处报同一个错。',
    '  升级到 ≥22.23（22.23 / 24 LTS 均已验证）后重试。',
  ])
}

console.log(`✓ Node ${process.versions.node} 满足 ${declared}，node:sqlite 编号占位符绑定正常`)
