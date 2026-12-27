#!/usr/bin/env node
/**
 * 为 D1+R2 恢复演练造源数据。
 *
 * 用真实 CloakBrowser 生成一个最小 profile bundle（不接入源 API 的 Stop 同步，
 * 避免本地 workerd 在大量 sync 小对象上传时长时间阻塞），再通过 HTTP 写入：
 * Browser + storage-state + bundle + snapshot + extension + proxy profile。
 * bundle 走客户端的正式路径（服务端已删除直接写 bundle 的接口）：
 * 持锁 → `PUT sync/bundle-staging/:versionId` → `POST sync/push`（full，parent 为空）→ 服务端提升为正式 bundle。
 * full push 不要求先上传 sync/objects，所以仍不会产生大量小对象上传。
 * 这样恢复后可以验证 D1 引用、R2 bundle/snapshot/extension，以及真实启动 Browser。
 *
 * 必填：--expect-country / --expect-timezone / --expect-locale（代理出口节点应解析出的地理信息，原样写入 source-data.json）。
 */
import { createRequire } from 'node:module'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const req = createRequire(resolve('apps/desktop/package.json'))
const { buildZip } = req('@mb-browser/shared')
const { chromium } = req('playwright-core')
const { binaryInfo } = await import(pathToFileURL(resolve('apps/desktop/node_modules/cloakbrowser/dist/index.js')).href)
const { createBundleTarGzip } = await import(pathToFileURL(resolve('packages/core/dist/sync/bundle-tar.js')).href)
const { buildBrowserManifest } = await import(pathToFileURL(resolve('packages/core/dist/sync/browser-manifest.js')).href)
const { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } = await import(pathToFileURL(resolve('packages/shared/dist/index.js')).href)

function argsMap(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--'))
      continue
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) {
      out[key] = next
      i++
    }
    else {
      out[key] = 'true'
    }
  }
  return out
}

function isLoopbackBase(value) {
  let url
  try {
    url = new URL(value)
  }
  catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return false
  // URL 已把 127.1 之类的写法规范成点分四段；`localhost.evil.test` 不等于 localhost
  return url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(url.hostname)
}

const args = argsMap(process.argv.slice(2))
const base = args.base ?? 'http://127.0.0.1:8787'
// 本脚本用本地种子管理员口令登录、建用户并写入演练数据，只允许打本机的 Worker
if (!isLoopbackBase(base))
  throw new Error(`--base must be a loopback http(s) URL (127.0.0.1 / localhost / [::1]), got: ${base}`)
const nodeJson = resolve(args['node-json'] ?? 'test-results/proxy-node.json')
const expectedCountry = args['expect-country']
const expectedTimezone = args['expect-timezone']
const expectedLocale = args['expect-locale']
// 期望值取决于所用代理节点的出口位置，不设默认值
if (!expectedCountry || !expectedTimezone || !expectedLocale || [expectedCountry, expectedTimezone, expectedLocale].includes('true')) {
  console.error([
    'usage: node scripts/seed-d1-r2-source.mjs [--base http://127.0.0.1:8787] [--node-json <node.json>] [--out <source-data.json>] \\',
    '         --expect-country <ISO country code> --expect-timezone <IANA timezone> --expect-locale <BCP 47 tag>',
    'missing required: --expect-country, --expect-timezone and --expect-locale',
  ].join('\n'))
  process.exit(2)
}
const outPath = resolve(args.out ?? 'test-results/d1-r2-restore/source-data.json')
const username = `drill-${Date.now().toString(36)}`
const password = randomBytes(12).toString('base64url')

function api(path, token, init = {}) {
  return fetch(`${base}${path}`, {
    ...init,
    headers: {
      // client audience 必需（与 core 的 API 客户端一致）
      [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION),
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  })
}

async function jsonOrThrow(res, label) {
  const body = await res.json().catch(() => ({}))
  if (!res.ok)
    throw new Error(`${label}: ${res.status} ${JSON.stringify(body)}`)
  return body
}

async function login(name, pw, audience) {
  const res = await api('/login', null, {
    method: 'POST',
    body: JSON.stringify({
      username: name,
      password: pw,
      audience,
      clientType: audience === 'admin' ? 'admin' : 'cli',
      machineId: 'd1-r2-seed',
    }),
  })
  const body = await jsonOrThrow(res, `login ${audience}`)
  if (!body?.data?.accessToken)
    throw new Error(`login ${audience}: missing accessToken`)
  return body.data.accessToken
}

function probeExtension() {
  return buildZip([
    {
      name: 'manifest.json',
      data: new TextEncoder().encode(JSON.stringify({
        manifest_version: 3,
        name: 'D1 R2 Drill Probe',
        version: '1.0',
        host_permissions: ['<all_urls>'],
        permissions: ['cookies'],
        content_scripts: [{
          matches: ['<all_urls>'],
          js: ['content.js'],
          run_at: 'document_idle',
        }],
      }, null, 2)),
    },
    {
      name: 'content.js',
      data: new TextEncoder().encode(
        'const marker = document.createElement("div");'
        + 'marker.id = "mb-ext-marker";'
        + 'marker.textContent = "MB-EXT-OK";'
        + 'document.documentElement.appendChild(marker);',
      ),
    },
  ])
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

async function uploadExtension(clientToken, browserId, bytes) {
  const sha = await sha256Hex(bytes)
  const creds = await jsonOrThrow(await api(
    `/api/browsers/${browserId}/extensions/upload-credentials`,
    clientToken,
    { method: 'POST', body: JSON.stringify({ originalSha256: sha, sizeBytes: bytes.byteLength }) },
  ), 'extension upload-credentials')

  const stagingUrl = creds.mode === 'presigned'
    ? creds.staging?.url
    : `${base}/api/browsers/${browserId}/extensions/staging/${sha}`
  const put = await fetch(stagingUrl, {
    method: 'PUT',
    headers: {
      ...(creds.mode === 'presigned'
        ? { 'Content-Type': creds.staging?.contentType ?? 'application/zip' }
        : { Authorization: `Bearer ${clientToken}`, 'Content-Type': 'application/zip' }),
    },
    body: bytes,
  })
  if (!put.ok)
    throw new Error(`extension staging PUT: ${put.status} ${await put.text().catch(() => '')}`)

  await jsonOrThrow(await api(`/api/browsers/${browserId}/extensions/commit`, clientToken, {
    method: 'POST',
    body: JSON.stringify({ originalSha256: sha }),
  }), 'extension commit')
  return sha
}

async function buildSeedBundle() {
  const dir = join(tmpdir(), `d1-r2-seed-${Date.now()}-${randomBytes(4).toString('hex')}`)
  const bundlePath = `${dir}.tar.gz`
  mkdirSync(dir, { recursive: true })
  try {
    const context = await chromium.launchPersistentContext(dir, {
      executablePath: binaryInfo().binaryPath,
      headless: true,
      args: process.platform === 'linux' ? ['--no-sandbox'] : [],
    })
    try {
      const page = await context.newPage()
      // 必须留下至少一个非空白 tab，否则 Desktop 启动会判定 Session restore failed。
      await page.goto('https://example.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 })
    }
    finally {
      await context.close().catch(() => {})
    }
    writeFileSync(join(dir, '.mb-profile-format'), '1\n', 'utf8')
    await createBundleTarGzip(dir, bundlePath)
    return { bytes: readFileSync(bundlePath), dir, bundlePath }
  }
  catch (error) {
    rmSync(dir, { recursive: true, force: true })
    rmSync(bundlePath, { force: true })
    throw error
  }
}

/** 写同步数据（bundle 暂存、push、正式 storage-state）都要求持锁；用完即释放，Admin 快照需要无人持锁。 */
async function withSyncLock(clientToken, browserId, fn) {
  const instanceId = randomUUID()
  await jsonOrThrow(await api('/api/sync/lock/acquire', clientToken, {
    method: 'POST',
    body: JSON.stringify({ browserId, instanceId, ttlSeconds: 600 }),
  }), `lock acquire ${browserId}`)
  try {
    return await fn(instanceId)
  }
  finally {
    await api('/api/sync/lock/release', clientToken, {
      method: 'POST',
      body: JSON.stringify({ browserId, instanceId }),
    }).catch(() => {})
  }
}

async function pushSeedBundle(clientToken, browserId, seed) {
  const files = await buildBrowserManifest(seed.dir)
  const versionId = randomUUID()
  const now = new Date().toISOString()
  await withSyncLock(clientToken, browserId, async (instanceId) => {
    const staged = await api(`/api/browsers/${browserId}/sync/bundle-staging/${versionId}`, clientToken, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/gzip', 'X-Instance-Id': instanceId },
      body: seed.bytes,
    })
    if (!staged.ok)
      throw new Error(`bundle staging PUT: ${staged.status} ${await staged.text().catch(() => '')}`)
    await jsonOrThrow(await api(`/api/browsers/${browserId}/sync/push`, clientToken, {
      method: 'POST',
      headers: { 'X-Instance-Id': instanceId },
      body: JSON.stringify({
        version: versionId,
        parentVersion: null,
        type: 'full',
        browserId,
        lastFullVersion: versionId,
        lastFullAt: now,
        deltaBytesSinceLastFull: 0,
        deltaCountSinceLastFull: 0,
        uploadedBytes: Object.values(files).reduce((n, f) => n + f.size, 0),
        createdAt: now,
        files,
        deleted: [],
      }),
    }), 'sync push')
  })
}

async function main() {
  const rawNode = JSON.parse(readFileSync(nodeJson, 'utf8'))
  const link = typeof rawNode.link === 'string' && rawNode.link.startsWith('vless://')
    ? rawNode.link
    : null
  if (!link)
    throw new Error(`node fixture has no vless link: ${nodeJson}`)

  const admin = await login('admin', process.env.E2E_PASSWORD ?? 'IgNDM84KjGxrcWyT', 'admin')
  const createdUser = await jsonOrThrow(await api('/api/admin/users', admin, {
    method: 'POST',
    body: JSON.stringify({ username, password, role: 'user', status: 'active' }),
  }), 'create user')

  const client = await login(username, password, 'client')

  const created = await jsonOrThrow(await api('/api/browsers', client, {
    method: 'POST',
    body: JSON.stringify({ name: `d1-r2-primary-${Date.now().toString(36)}` }),
  }), 'create primary browser')
  const primary = created
  const second = await jsonOrThrow(await api('/api/browsers', client, {
    method: 'POST',
    body: JSON.stringify({ name: `d1-r2-secondary-${Date.now().toString(36)}` }),
  }), 'create secondary browser')

  const profile = await jsonOrThrow(await api('/api/proxy-profiles', admin, {
    method: 'POST',
    body: JSON.stringify({
      name: `d1-r2-proxy-${Date.now().toString(36)}`,
      kind: 'core',
      config: { protocol: 'vless', link },
    }),
  }), 'create proxy profile')

  // 普通用户只能绑定分配给自己的档案
  await jsonOrThrow(await api(`/api/proxy-profiles/${profile.id}/grants/${createdUser.id}`, admin, {
    method: 'PUT',
  }), 'grant proxy profile')

  await jsonOrThrow(await api(`/api/browsers/${primary.id}/browser-config`, client, {
    method: 'PUT',
    body: JSON.stringify({ proxyProfileId: profile.id, client: 'desktop' }),
  }), 'bind proxy profile')

  const storageState = {
    cookies: [{
      name: 'd1_r2_drill',
      value: 'ok',
      domain: 'example.com',
      path: '/',
      expires: -1,
      httpOnly: false,
      secure: false,
      sameSite: 'Lax',
    }],
    origins: [],
  }
  // 正式 storage-state 只接受当前持锁者的写入
  for (const browser of [primary, second]) {
    await withSyncLock(client, browser.id, async (instanceId) => {
      const res = await api(`/api/browsers/${browser.id}/storage-state`, client, {
        method: 'PUT',
        headers: { 'X-Instance-Id': instanceId },
        body: JSON.stringify(storageState),
      })
      if (!res.ok)
        throw new Error(`storage-state ${browser.id}: ${res.status} ${await res.text().catch(() => '')}`)
    })
  }

  const extensionSha = await uploadExtension(client, primary.id, probeExtension())

  const bundleSeed = await buildSeedBundle()
  try {
    await pushSeedBundle(client, primary.id, bundleSeed)
    const snapshot = await jsonOrThrow(await api(
      `/api/admin/browsers/${primary.id}/snapshots`,
      admin,
      { method: 'POST' },
    ), 'create snapshot')

    writeFileSync(outPath, `${JSON.stringify({
      browserId: primary.id,
      browserName: primary.name,
      secondBrowserId: second.id,
      secondBrowserName: second.name,
      profileId: profile.id,
      profileName: profile.name,
      username,
      password,
      extensionSha,
      bundleBytes: bundleSeed.bytes.byteLength,
      snapshotId: snapshot.id,
      expectedCountry,
      expectedTimezone,
      expectedLocale,
    }, null, 2)}\n`, 'utf8')
  }
  finally {
    rmSync(bundleSeed.dir, { recursive: true, force: true })
    rmSync(bundleSeed.bundlePath, { force: true })
  }
  console.log(`[seed] source data prepared: ${outPath}`)
}

await main()