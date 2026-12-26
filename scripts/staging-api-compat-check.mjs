#!/usr/bin/env node
/**
 * 发布演练：旧客户端 / 新 API 兼容性检查。
 *
 * 模拟旧客户端（Desktop/CLI）的行为：
 * - 只用旧字段创建 Browser、读列表、改 Browser config；
 * - 在存在扩展/代理档案数据的情况下执行旧格式写入；
 * - 断言新表/新列/新接口只是附加，不删除扩展或代理档案数据。
 *
 * 用法：
 *   node scripts/staging-api-compat-check.mjs --api-base-url http://127.0.0.1:8791 \
 *     [--json-out test-results/.../compat.json]
 *
 * 需要先构建 packages/shared（buildZip 来自其 dist）。
 * 不会打印 token / 密码 / 节点配置。
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sharedDist = join(root, 'packages/shared/dist/index.js')

function parseArgs(argv) {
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

const args = parseArgs(process.argv.slice(2))
const apiBaseUrl = (args['api-base-url'] ?? process.env.E2E_API_URL ?? 'http://127.0.0.1:8791').replace(/\/+$/, '')
const username = args.username ?? process.env.E2E_USERNAME ?? 'admin'
const password = args.password ?? process.env.E2E_PASSWORD ?? 'IgNDM84KjGxrcWyT'
const jsonOut = args['json-out'] ? resolve(args['json-out']) : null

if (!existsSync(sharedDist)) {
  console.error(`缺少 ${sharedDist}，先运行 shared build。`)
  process.exit(2)
}
const { buildZip } = await import(pathToFileURL(sharedDist).href)

const checks = []
const startedAt = new Date().toISOString()

function check(name, ok, details) {
  checks.push({ name, ok: Boolean(ok), details: details ?? null })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${details ? ` — ${JSON.stringify(details)}` : ''}`)
  return Boolean(ok)
}

async function request(path, { method = 'GET', token, body, headers } = {}) {
  const res = await fetch(`${apiBaseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  }
  catch {
    // 保留原始文本供断言
  }
  return { status: res.status, ok: res.ok, json, text, headers: res.headers }
}

async function login(audience, attempt = 0) {
  const res = await request('/login', {
    method: 'POST',
    body: {
      username,
      password,
      audience,
      clientType: audience === 'admin' ? 'admin' : 'cli',
      machineId: 'staging-compat-check',
    },
  })
  if (res.status === 429 && attempt < 2) {
    const retryAfter = Number.parseInt(res.headers.get('retry-after') ?? '5', 10)
    await new Promise(r => setTimeout(r, (Number.isFinite(retryAfter) ? retryAfter : 5) * 1000 + 250))
    return login(audience, attempt + 1)
  }
  if (!res.ok || !res.json?.success || !res.json?.data?.accessToken)
    throw new Error(`login(${audience}) failed: ${res.status}`)
  return res.json.data.accessToken
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function buildLegacyProbeZip() {
  return buildZip([
    {
      name: 'manifest.json',
      data: new TextEncoder().encode(JSON.stringify({
        manifest_version: 3,
        name: 'Compat Probe',
        version: '1.0',
        permissions: ['cookies'],
        host_permissions: ['<all_urls>'],
        content_scripts: [{ matches: ['<all_urls>'], js: ['content.js'], run_at: 'document_idle' }],
      }, null, 2)),
    },
    {
      name: 'content.js',
      data: new TextEncoder().encode('document.documentElement.dataset.compatProbe = "1"\n'),
    },
  ])
}

async function uploadProbeExtension(token, browserId) {
  const bytes = buildLegacyProbeZip()
  const originalSha256 = sha256Hex(bytes)
  const creds = await request(`/api/browsers/${browserId}/extensions/upload-credentials`, {
    method: 'POST',
    token,
    body: { originalSha256, sizeBytes: bytes.byteLength },
  })
  if (!creds.ok)
    throw new Error(`upload-credentials ${creds.status}: ${creds.text.slice(0, 200)}`)

  if (creds.json.mode === 'presigned') {
    const put = await fetch(creds.json.staging.url, {
      method: 'PUT',
      headers: { 'Content-Type': creds.json.staging.contentType ?? 'application/zip' },
      body: bytes,
    })
    if (!put.ok)
      throw new Error(`presigned staging PUT ${put.status}`)
  }
  else {
    // worker_proxy 需要原始 zip 字节，不能用 JSON helper
    const rawPut = await fetch(`${apiBaseUrl}/api/browsers/${browserId}/extensions/staging/${originalSha256}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/zip' },
      body: bytes,
    })
    if (!rawPut.ok)
      throw new Error(`worker_proxy staging PUT ${rawPut.status}`)
  }

  const commit = await request(`/api/browsers/${browserId}/extensions/commit`, {
    method: 'POST',
    token,
    body: { originalSha256 },
  })
  if (!commit.ok)
    throw new Error(`extension commit ${commit.status}: ${commit.text.slice(0, 200)}`)
  return { extension: commit.json.extension, mode: creds.json.mode }
}

async function main() {
  console.log(`compat target: ${apiBaseUrl}`)
  const adminToken = await login('admin')
  const clientToken = await login('client')

  // 本地隔离 D1 没有平台 R2 凭证：补一个 default + worker_proxy 账户，
  // 让扩展上传走本地 R2 binding（不访问网络）。已有配置时不动。
  const accountsRes = await request('/api/admin/cloudflare-accounts', { token: adminToken })
  const accounts = Array.isArray(accountsRes.json) ? accountsRes.json : []
  const defaultAccount = accounts.find(a => a.isDefault && a.status === 'active') ?? null
  if (!defaultAccount) {
    const created = await request('/api/admin/cloudflare-accounts', {
      method: 'POST',
      token: adminToken,
      body: {
        name: 'staging-drill-local-r2',
        accountId: 'staging-drill-account',
        r2Bucket: 'mb-browsers',
        accessKeyId: 'staging-drill-access-key',
        secretAccessKey: 'staging-drill-secret-key',
        isDefault: true,
        useWorkerProxy: true,
        status: 'active',
      },
    })
    check('默认 R2 账户可配置（本地 worker_proxy）', created.status === 201, {
      useWorkerProxy: created.json?.useWorkerProxy ?? null,
    })
  }
  else {
    check('默认 R2 账户已存在', true, {
      useWorkerProxy: defaultAccount.useWorkerProxy,
    })
  }

  const browserName = `compat-legacy-${Date.now()}`
  let browserId = null
  let profileId = null
  let extensionId = null

  try {
    // 1. 旧客户端创建：只传 name
    const created = await request('/api/browsers', {
      method: 'POST',
      token: clientToken,
      body: { name: browserName },
    })
    check('旧 payload 创建 Browser', created.status === 201 && Boolean(created.json?.id), {
      status: created.status,
    })
    browserId = created.json.id
    const classicKeys = [
      'id',
      'name',
      'userAgent',
      'fingerprintSeed',
      'r2Prefix',
      'notes',
      'groupId',
      'groupName',
      'tags',
      'createdAt',
      'updatedAt',
      'ownerUserId',
      'ownerUsername',
      'isPool',
      'accessRole',
      'capabilities',
    ]
    const missing = classicKeys.filter(key => !(key in created.json))
    check('创建响应保留经典 Browser 字段', missing.length === 0, { missing })

    // 2. 旧客户端列表 / 单条读取
    const list = await request('/api/browsers', { token: clientToken })
    check('旧客户端列表可用', list.status === 200 && Array.isArray(list.json), { status: list.status })
    const listed = Array.isArray(list.json) ? list.json.find(b => b.id === browserId) : null
    check('列表仍包含新建 Browser 且无新增必填字段', Boolean(listed), {
      extraKeys: listed ? Object.keys(listed).filter(k => !classicKeys.includes(k)) : [],
    })

    const single = await request(`/api/browsers/${browserId}`, { token: clientToken })
    check('单条 Browser 读取可用', single.status === 200 && single.json?.id === browserId, {
      status: single.status,
    })

    // 3. 旧 config 形状：proxy 四字段 + geo/timezone/locale，不含 proxyProfileId
    const config0 = await request(`/api/browsers/${browserId}/browser-config`, { token: clientToken })
    check('Browser config 保留 legacy proxy 字段', config0.status === 200
      && config0.json?.proxy
      && 'server' in config0.json.proxy
      && 'username' in config0.json.proxy
      && 'bypass' in config0.json.proxy
      && 'hasPassword' in config0.json.proxy, { status: config0.status })
    check('未绑定时 proxyProfile 为 null（旧客户端无需理解新字段）', config0.json?.proxyProfile === null)

    const legacyConfig = {
      userAgent: 'legacy-desktop/1.0',
      proxy: {
        server: 'http://127.0.0.1:18080',
        username: 'legacy-user',
        password: 'legacy-pass',
        bypass: '',
      },
      geoMode: 'manual',
      timezone: 'UTC',
      locale: 'en-US',
      humanize: false,
      viewport: { width: 1280, height: 720 },
      client: 'desktop',
    }
    const cfg1 = await request(`/api/browsers/${browserId}/browser-config`, {
      method: 'PUT',
      token: clientToken,
      body: legacyConfig,
    })
    check('旧 config payload 可写入', cfg1.status === 200
      && cfg1.json?.userAgent === legacyConfig.userAgent
      && cfg1.json?.proxy?.server === legacyConfig.proxy.server
      && cfg1.json?.proxy?.hasPassword === true, { status: cfg1.status })

    // 4. 造出扩展 + 代理档案数据
    const profile = await request('/api/proxy-profiles', {
      method: 'POST',
      token: adminToken,
      body: {
        name: `compat-profile-${Date.now()}`,
        kind: 'core',
        config: {
          protocol: 'vless',
          node: {
            name: 'compat-dummy',
            server: '127.0.0.1',
            port: 443,
            uuid: randomUUID(),
            tls: true,
            servername: 'example.com',
            network: 'tcp',
            flow: null,
            wsPath: null,
            wsHost: null,
            grpcServiceName: null,
            realityPublicKey: null,
            realityShortId: null,
            clientFingerprint: null,
            skipCertVerify: false,
          },
        },
      },
    })
    check('代理档案可创建（0011 新表）', profile.status === 201 && Boolean(profile.json?.id), {
      status: profile.status,
    })
    profileId = profile.json.id

    const bound = await request(`/api/browsers/${browserId}/browser-config`, {
      method: 'PUT',
      token: clientToken,
      body: { proxyProfileId: profileId, client: 'admin' },
    })
    check('Browser 可绑定代理档案', bound.status === 200 && bound.json?.proxyProfile?.id === profileId, {
      status: bound.status,
    })

    const uploaded = await uploadProbeExtension(clientToken, browserId)
    extensionId = uploaded.extension?.id ?? null
    check('扩展上传可用（0010/0013 新表/新列）', Boolean(extensionId), { mode: uploaded.mode })
    check('扩展新权限/风险字段为附加', Array.isArray(uploaded.extension?.permissions)
      && Array.isArray(uploaded.extension?.riskFlags)
      && uploaded.extension.riskFlags.includes('all_urls')
      && uploaded.extension.riskFlags.includes('cookies'), {
      riskFlags: uploaded.extension?.riskFlags ?? null,
    })
    check('扩展保留旧客户端字段', ['id', 'browserId', 'name', 'version', 'sha256', 'originalSha256', 'chromiumExtensionId', 'sizeBytes', 'createdAt', 'createdByUserId']
      .every(key => key in (uploaded.extension ?? {})), {})

    // 5. 关键兼容性：旧客户端再次 PUT config —— 不传 proxyProfileId，甚至清空 legacy proxy
    const cfg2 = await request(`/api/browsers/${browserId}/browser-config`, {
      method: 'PUT',
      token: clientToken,
      body: { proxy: null, client: 'cli' },
    })
    check('旧 payload 清空 legacy proxy 不会解绑 proxyProfileId', cfg2.status === 200
      && cfg2.json?.proxyProfile?.id === profileId
      && cfg2.json?.proxy?.server === null, {
      status: cfg2.status,
      proxyProfile: cfg2.json?.proxyProfile ?? null,
    })

    // 6. 数据保留：扩展 / 档案 / 绑定仍在
    const extensions = await request(`/api/browsers/${browserId}/extensions`, { token: clientToken })
    check('旧写入后扩展数据仍在', extensions.status === 200
      && Array.isArray(extensions.json?.extensions)
      && extensions.json.extensions.some(e => e.id === extensionId), {
      count: extensions.json?.extensions?.length ?? null,
    })

    const profiles = await request('/api/proxy-profiles', { token: clientToken })
    check('旧写入后代理档案仍在', profiles.status === 200
      && Array.isArray(profiles.json)
      && profiles.json.some(p => p.id === profileId), {
      status: profiles.status,
    })

    const configAfter = await request(`/api/browsers/${browserId}/browser-config`, { token: clientToken })
    check('旧写入后绑定关系仍在', configAfter.json?.proxyProfile?.id === profileId)

    const secrets = await request(`/api/browsers/${browserId}/launch-secrets`, { token: clientToken })
    check('legacy launch-secrets 端点仍可用', secrets.status === 200 && 'proxyPassword' in (secrets.json ?? {}), {
      status: secrets.status,
    })
  }
  finally {
    if (browserId && extensionId)
      await request(`/api/browsers/${browserId}/extensions/${extensionId}`, { method: 'DELETE', token: clientToken }).catch(() => {})
    if (browserId)
      await request(`/api/browsers/${browserId}`, { method: 'DELETE', token: clientToken }).catch(() => {})
    if (profileId)
      await request(`/api/proxy-profiles/${profileId}`, { method: 'DELETE', token: adminToken }).catch(() => {})
  }

  const failed = checks.filter(c => !c.ok)
  const result = {
    apiBaseUrl,
    startedAt,
    finishedAt: new Date().toISOString(),
    summary: { total: checks.length, passed: checks.length - failed.length, failed: failed.length },
    checks,
  }
  if (jsonOut) {
    mkdirSync(dirname(jsonOut), { recursive: true })
    writeFileSync(jsonOut, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
  }
  console.log(`\ncompat: ${result.summary.passed}/${result.summary.total} passed`)
  if (failed.length > 0) {
    console.error(`failed: ${failed.map(f => f.name).join('; ')}`)
    process.exitCode = 1
  }
}

await main().catch((err) => {
  console.error(`compat check crashed: ${err instanceof Error ? err.message : String(err)}`)
  process.exitCode = 2
})