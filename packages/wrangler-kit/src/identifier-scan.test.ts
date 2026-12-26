import { describe, expect, it } from 'vitest'
import { findIdentifierLeaks } from './identifier-scan.js'

/** 阻止 Cloudflare 账户 ID 与真实 workers.dev / pages.dev 子域入库。 */
// 样例在运行时拼出来，避免本文件自己被 check:identifiers 拦下；主机名都是虚构的
const FAKE_ID = '0123456789abcdef'.repeat(2)
const WORKERS = ['workers', 'dev'].join('.')
const PAGES = ['pages', 'dev'].join('.')
describe('findIdentifierLeaks', () => {
  it('flags a 32-hex account id', () => {
    const leaks = findIdentifierLeaks('a.ts', `const id = "${FAKE_ID}"\n`)
    expect(leaks).toEqual([{ file: 'a.ts', line: 1, kind: 'account_id', match: FAKE_ID }])
  })

  it('does not flag uuids', () => {
    expect(findIdentifierLeaks('a.ts', '11111111-2222-3333-4444-555555555555')).toEqual([])
  })

  it('flags real workers.dev / pages.dev hosts', () => {
    const text = [
      `https://my-api.someone123.${WORKERS}`,
      `see https://0a1b2c3d.my-admin-x1.${PAGES}/health`,
      `https://my-admin.${PAGES}`,
    ].join('\n')
    expect(findIdentifierLeaks('d.md', text).map(l => [l.line, l.kind])).toEqual([
      [1, 'workers_dev'],
      [2, 'pages_dev'],
      [3, 'pages_dev'],
    ])
  })

  it('allows placeholders', () => {
    const text = [
      'https://<your-worker>.workers.dev',
      'https://<worker>.<subdomain>.workers.dev',
      'https://<your-worker>.<your-subdomain>.workers.dev',
      'https://<project>.pages.dev',
      'https://mb-browser-api.example.workers.dev',
      '`workers.dev`/`pages.dev` 被阻断',
    ].join('\n')
    expect(findIdentifierLeaks('d.md', text)).toEqual([])
  })

  it('honours an inline allow marker', () => {
    expect(findIdentifierLeaks('x.d.ts', '// hash: 8379c2d36fa7d9ede4a5774fe6c25d46 identifier-scan:allow')).toEqual([])
  })

  it('flags an upper-case or mixed-case 32-hex account id', () => {
    expect(findIdentifierLeaks('a.ts', FAKE_ID.toUpperCase()).map(l => l.kind)).toEqual(['account_id'])
    const mixed = FAKE_ID.slice(0, 16).toUpperCase() + FAKE_ID.slice(16)
    expect(findIdentifierLeaks('a.ts', `id=${mixed}`).map(l => l.kind)).toEqual(['account_id'])
  })

  it('flags a real D1 database_id UUID in a config context, in any case', () => {
    const uuid = ['0a1b2c3d', '4e5f', '6789', 'abcd', 'ef0123456789'].join('-')
    const text = [
      `"database_id": "${uuid}",`,
      `database_id = "${uuid.toUpperCase()}"`,
      `D1_DATABASE_ID=${uuid}`,
      `  database_id: '${uuid}'`,
    ].join('\n')
    expect(findIdentifierLeaks('wrangler.jsonc', text).map(l => [l.line, l.kind, l.match.toLowerCase()])).toEqual([
      [1, 'database_id', uuid],
      [2, 'database_id', uuid],
      [3, 'database_id', uuid],
      [4, 'database_id', uuid],
    ])
  })

  it('database_id placeholders and unrelated UUIDs are not flagged', () => {
    const text = [
      '"database_id": "00000000-0000-0000-0000-000000000000"',
      '"database_id": "<your-d1-database-id>"',
      'const requestId = "11111111-2222-3333-4444-555555555555"',
    ].join('\n')
    expect(findIdentifierLeaks('wrangler.jsonc.example', text)).toEqual([])
  })

  /** 64 位十六进制密钥、公网 IPv4 字面量、个人路径。样例同样在运行时拼出来。 */
  describe('hex secrets, public IPv4 and personal paths', () => {
    const HEX64 = 'c0ffee1234abcdef'.repeat(4)
    const ip = (...octets: number[]) => octets.join('.')
    const unixHome = (root: 'Users' | 'home', name: string) => ['', root, name].join('/')

    it('flags a 64-hex literal that is not described as a hash', () => {
      expect(findIdentifierLeaks('.env', `JWT_SECRET=${HEX64}`)).toEqual([
        { file: '.env', line: 1, kind: 'hex_secret', match: HEX64 },
      ])
      expect(findIdentifierLeaks('a.md', `key: \`${HEX64.toUpperCase()}\``).map(l => l.kind)).toEqual(['hex_secret'])
    })

    it('does not flag 64-hex on a line that says it is a hash', () => {
      const text = [
        `sha256: ${HEX64}`,
        `"sha256": "${HEX64}",`,
        `SHA-256 \`${HEX64}\``,
        `"computedHash": "${HEX64}"`,
        `integrity checksum ${HEX64}`,
      ].join('\n')
      expect(findIdentifierLeaks('lock.json', text)).toEqual([])
    })

    it('does not flag longer hex runs or a 64-hex slice of them', () => {
      expect(findIdentifierLeaks('a.ts', `${HEX64}${HEX64}`)).toEqual([])
    })

    it('flags public IPv4 literals', () => {
      const a = ip(45, 33, 12, 7)
      const b = ip(198, 51, 101, 1)
      const text = [`直连 \`${a}\` → 代理`, `http://${b}:8080/x`, `ssh root@${a}`].join('\n')
      expect(findIdentifierLeaks('n.md', text).map(l => [l.line, l.kind, l.match])).toEqual([
        [1, 'public_ipv4', a],
        [2, 'public_ipv4', b],
        [3, 'public_ipv4', a],
      ])
    })

    it('allows reserved, private and documentation ranges', () => {
      const text = [
        ip(127, 0, 0, 1),
        ip(0, 0, 0, 0),
        ip(10, 1, 2, 3),
        ip(172, 16, 0, 1),
        ip(172, 31, 255, 254),
        ip(192, 168, 1, 122),
        ip(169, 254, 1, 1),
        ip(100, 64, 0, 1),
        ip(192, 0, 2, 10),
        ip(198, 51, 100, 7),
        ip(203, 0, 113, 9),
        ip(198, 18, 0, 1),
        ip(224, 0, 0, 1),
        ip(255, 255, 255, 255),
      ].join('\n')
      expect(findIdentifierLeaks('n.md', text)).toEqual([])
    })

    it('flags the neighbours of the allowed ranges', () => {
      const text = [ip(172, 32, 0, 1), ip(100, 128, 0, 1), ip(192, 0, 3, 1), ip(203, 0, 114, 1), ip(11, 0, 0, 1)].join('\n')
      expect(findIdentifierLeaks('n.md', text).map(l => l.kind)).toEqual(Array.from({ length: 5 }, () => 'public_ipv4'))
    })

    it('allows well-known resolvers and conventional example addresses', () => {
      const text = [ip(1, 1, 1, 1), ip(1, 0, 0, 1), ip(8, 8, 8, 8), ip(8, 8, 4, 4), ip(9, 9, 9, 9), ip(1, 2, 3, 4), ip(5, 6, 7, 8)].join(' ')
      expect(findIdentifierLeaks('n.md', text)).toEqual([])
    })

    it('does not mistake version strings or decimals for addresses', () => {
      const text = [
        `Chrome/${ip(145, 0, 0, 0)} Safari/537.36`,
        `CloakBrowser ${ip(145, 0, 7632, 109)}.2`,
        `v${ip(45, 33, 12, 7)}`,
        `${ip(45, 33, 12, 7)}.5`,
        `M5.403.036.65-2.564.7.932`,
        `${ip(45, 33, 12)}.007`,
        `${ip(45, 33, 12)}.256`,
      ].join('\n')
      expect(findIdentifierLeaks('n.md', text)).toEqual([])
    })

    it('skips the address rule in svg path data', () => {
      expect(findIdentifierLeaks('icon.svg', `<path d="M3-${ip(16, 32, 8, 8)} z"/>`)).toEqual([])
    })

    it('flags personal home directories', () => {
      const mac = `${unixHome('Users', 'jdoe')}/projects/app`
      const linux = `${unixHome('home', 'jdoe42')}/.config`
      const win = ['C:', 'Users', 'J.Doe', 'app'].join('\\')
      const winEscaped = ['C:', 'Users', 'jdoe', 'app'].join('\\\\')
      const text = [`cd ${mac}`, `PATH=${linux}`, win, `"${winEscaped}"`].join('\n')
      expect(findIdentifierLeaks('r.md', text).map(l => [l.line, l.kind, l.match])).toEqual([
        [1, 'personal_path', unixHome('Users', 'jdoe')],
        [2, 'personal_path', unixHome('home', 'jdoe42')],
        [3, 'personal_path', ['C:', 'Users', 'J.Doe'].join('\\')],
        [4, 'personal_path', ['C:', 'Users', 'jdoe'].join('\\\\')],
      ])
    })

    it('allows placeholder users and non-home uses of the same words', () => {
      const text = [
        `${unixHome('home', 'user')}/x`,
        `${unixHome('home', 'u')}/b1`,
        `${unixHome('home', 'test')}/x`,
        `${unixHome('home', 'runner')}/work`,
        `${unixHome('Users', 'alice')}/x`,
        `${unixHome('Users', 'Shared')}/x`,
        ['C:', 'Users', 'alice', 'app'].join('\\'),
        `${['', 'home', ''].join('/')}<user>/x`,
        `${['', 'home', ''].join('/')}$USER/x`,
        `${['', 'home', ''].join('/')}.../x`,
        `${['', 'home', ''].join('/')}.mb-browser`,
        `https://site.invalid${unixHome('home', 'jdoe')}`,
        `src${unixHome('Users', 'jdoe')}.ts`,
        `router.push('${['', 'users', '1'].join('/')}')`,
      ].join('\n')
      expect(findIdentifierLeaks('r.md', text)).toEqual([])
    })

    it('the allow marker covers the new rules too', () => {
      expect(findIdentifierLeaks('n.md', `${ip(45, 33, 12, 7)} ${HEX64} identifier-scan:allow`)).toEqual([])
    })
  })
})
