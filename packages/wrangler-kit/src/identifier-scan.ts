/**
 * 扫描文本中的 Cloudflare 账户 ID（32 位十六进制，大小写均算）、真实 workers.dev / pages.dev 主机名，
 * 以及配置上下文里的 D1 `database_id`（单独的 UUID 太常见，只在紧跟 database_id 时才算）。
 * 占位符（含 `<`…`>` 或 `example`）不算；某行确需保留时在该行写 `identifier-scan:allow`。
 *
 * 另外三类：
 * - `hex_secret`：64 位十六进制（JWT / 加密密钥的常见形态）。同一行写明是哈希（sha256 / hash / digest / checksum / integrity）的不算。
 * - `public_ipv4`：公网 IPv4 字面量。私有、环回、链路本地、CGNAT、RFC 5737 文档地址段、基准测试段、组播与保留段不算；
 *   常见公共 DNS 与惯用示例值（1.2.3.4 等）不算；`.svg` 的路径数据不查。
 * - `personal_path`：`/Users/<name>`、`/home/<name>`、`X:\Users\<name>`。占位用户名（user / alice / runner …）不算。
 */
export interface IdentifierLeak {
  file: string
  line: number
  kind: 'account_id' | 'workers_dev' | 'pages_dev' | 'database_id' | 'hex_secret' | 'public_ipv4' | 'personal_path'
  match: string
}

const ACCOUNT_ID_RE = /(?<![0-9a-f-])[0-9a-f]{32}(?![0-9a-f-])/gi
// jsonc / toml / yaml / env 的写法：database_id 后跟 `:` 或 `=`，值可带引号
const DATABASE_ID_RE = /database_id["']?\s*[:=]\s*["']?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?![0-9a-f-])/gi
const PLACEHOLDER_UUID_RE = /^[0-]+$/
// 主机名：至少一段真实标签 + .workers.dev / .pages.dev；占位符里有 `<`，不会匹配这个字符集
const HOST_RE = /(?<![\w<>.-])((?:[a-z0-9-]+\.)+)(workers|pages)\.dev\b/gi
const ALLOW_MARKER = 'identifier-scan:allow'

const HEX64_RE = /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/gi
const HASH_CONTEXT_RE = /sha-?256|hash|digest|checksum|integrity/i

// 前面不能是单词字符 / 点（版本号、小数的一部分），也不能是「字母 + /」（UA 里的 Chrome/145.0.0.0）；
// 后面不能再接数字或 `.数字`（五段版本号）。
const IPV4_RE = /(?<![\w.])(?<![a-z]\/)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\d|\.\d)/gi
// 公共 DNS 与文档 / 测试里惯用的示例值
const WELL_KNOWN_IPV4 = new Set(['1.1.1.1', '1.0.0.1', '8.8.8.8', '8.8.4.4', '9.9.9.9', '1.2.3.4', '5.6.7.8'])

function isPublicIpv4(octets: string[]): boolean {
  // 带前导零的段不是地址写法（多半是 SVG 路径或编号）
  if (octets.some(o => o.length > 1 && o.startsWith('0')))
    return false
  const [a, b, c, d] = octets.map(Number) as [number, number, number, number]
  if (a > 255 || b > 255 || c > 255 || d > 255)
    return false
  if (a === 0 || a === 10 || a === 127 || a >= 224)
    return false
  if (a === 100 && b >= 64 && b <= 127)
    return false
  if (a === 169 && b === 254)
    return false
  if (a === 172 && b >= 16 && b <= 31)
    return false
  if (a === 192 && b === 168)
    return false
  // RFC 5737 文档地址段
  if ((a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113))
    return false
  // 192.0.0.0/24（IETF 协议分配）、198.18.0.0/15（基准测试）
  if ((a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19)))
    return false
  return true
}

// `/Users/`、`/home/` 必须是路径开头（前面不是单词字符等），否则 URL 路径与相对路径会误报；
// Windows 分隔符可能是源码里转义后的 `\\`。用户名须以字母数字开头，`<user>`、`$USER`、`...` 因此不匹配。
// 不加 i：`/users/1` 这类 REST 路径不是家目录
const PERSONAL_PATH_RE = /(?<![\w.~>)\]}-])(?:\/(?:Users|home)\/|[A-Za-z]:\\+Users\\+)([A-Za-z0-9][\w.-]*)/g
const PLACEHOLDER_USERS = new Set([
  'u', 'user', 'username', 'name', 'me', 'you', 'your-user', 'yourname', 'test', 'tester', 'alice', 'bob',
  'runner', 'example', 'foo', 'shared', 'public', 'default',
])

export function findIdentifierLeaks(file: string, text: string): IdentifierLeak[] {
  const leaks: IdentifierLeak[] = []
  const lines = text.split('\n')
  const isSvg = /\.svg$/i.test(file)
  lines.forEach((content, index) => {
    if (content.includes(ALLOW_MARKER))
      return
    for (const m of content.matchAll(ACCOUNT_ID_RE))
      leaks.push({ file, line: index + 1, kind: 'account_id', match: m[0] })
    for (const m of content.matchAll(DATABASE_ID_RE)) {
      if (!PLACEHOLDER_UUID_RE.test(m[1]!))
        leaks.push({ file, line: index + 1, kind: 'database_id', match: m[1]! })
    }
    if (!HASH_CONTEXT_RE.test(content)) {
      for (const m of content.matchAll(HEX64_RE))
        leaks.push({ file, line: index + 1, kind: 'hex_secret', match: m[0] })
    }
    if (!isSvg) {
      for (const m of content.matchAll(IPV4_RE)) {
        if (!WELL_KNOWN_IPV4.has(m[0]) && isPublicIpv4([m[1]!, m[2]!, m[3]!, m[4]!]))
          leaks.push({ file, line: index + 1, kind: 'public_ipv4', match: m[0] })
      }
    }
    for (const m of content.matchAll(PERSONAL_PATH_RE)) {
      if (!PLACEHOLDER_USERS.has(m[1]!.toLowerCase()))
        leaks.push({ file, line: index + 1, kind: 'personal_path', match: m[0] })
    }
    for (const m of content.matchAll(HOST_RE)) {
      const labels = m[1]!
      // 紧挨着 `>`（如 `<subdomain>.workers.dev`）由负向后顾排除；这里再排除 example 占位
      if (/(^|\.)example\./i.test(labels))
        continue
      leaks.push({ file, line: index + 1, kind: m[2]!.toLowerCase() === 'workers' ? 'workers_dev' : 'pages_dev', match: m[0] })
    }
  })
  return leaks
}
