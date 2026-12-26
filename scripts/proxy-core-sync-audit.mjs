#!/usr/bin/env node
/**
 * 一次性运维脚本：列出已进入 R2 同步历史的 `.proxy-core/` 条目（旧客户端把代理内核
 * 配置 config.json——含节点凭据——放在 browserDir 内，每次 Stop 都进了 manifest、对象、bundle 与快照）。
 *
 * 默认 dry-run：只读，输出各 Browser 受影响的版本、路径与对象 hash。
 * `--apply`：从受影响的版本 JSON 中删去这些条目（保留原 metadata 与写入时间，见 rewriteMetadata），
 *   并删除只被这些条目引用的对象。
 *   bundle.tar.gz 与 History 快照（tar.gz）无法原地改写，只列出；需要在 Browser 下次正常 Stop
 *   （新客户端全量上传不再带该目录）或强制上传后自然替换，快照按保留期过期或手动删除。
 *   无论是否 apply，凭据都已暴露在 R2 中：清单里的代理节点应轮换凭据。
 *
 * 环境变量（S3 兼容 API，只在本机使用，不写入仓库）：
 *   R2_ACCOUNT_ID 或 R2_ENDPOINT、R2_ACCESS_KEY_ID、R2_SECRET_ACCESS_KEY、R2_BUCKET（默认 mb-browsers）
 *
 * `--apply` 会直接改写并删除 R2 对象，而 R2_BUCKET 的默认值就是生产桶名：
 *   执行前打印目标桶与端点，要求在终端输入桶名确认；非交互环境用 `--confirm-bucket <桶名>` 显式给出，
 *   两者都没有或不一致时不做任何修改。
 *
 * 用法：
 *   node scripts/proxy-core-sync-audit.mjs [--browser <id>] [--out <report.json>] [--apply [--confirm-bucket <桶名>]]
 *   node scripts/proxy-core-sync-audit.mjs --self-test
 */
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { createR2Client } from './lib/r2-s3-client.mjs'

const PROXY_PREFIX = '.proxy-core/'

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

/** 路径是否属于旧代理内核目录（任一路径段为 `.proxy-core`）。 */
export function isProxyCorePath(relPath) {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '')
  return normalized.startsWith(PROXY_PREFIX) || normalized.split('/').includes('.proxy-core')
}

/**
 * 纯函数：给定一个 Browser 的全部版本 JSON，算出受影响条目、改写后的版本、可删除的对象 hash。
 * 只被 `.proxy-core/` 条目引用、不被任何其他条目引用的 hash 才可删除。
 */
export function planBrowserCleanup(versions) {
  const findings = []
  const keepHashes = new Set()
  const proxyHashes = new Set()
  const rewritten = []
  for (const version of versions) {
    const files = version.files ?? {}
    let touched = false
    const nextFiles = {}
    for (const [path, entry] of Object.entries(files)) {
      if (isProxyCorePath(path)) {
        touched = true
        findings.push({ version: version.version, path, hash: entry.hash, size: entry.size })
        proxyHashes.add(entry.hash)
      }
      else {
        nextFiles[path] = entry
        keepHashes.add(entry.hash)
      }
    }
    if (touched)
      rewritten.push({ ...version, files: nextFiles })
  }
  const deletableHashes = [...proxyHashes].filter(h => !keepHashes.has(h)).sort()
  return { findings, rewritten, deletableHashes }
}

/**
 * PUT 改写会把对象的 uploaded 刷新成「现在」，而服务端的版本保留按时间取最新 N 个。
 * 改写时带回原有的自定义 metadata；旧版本没有 createdat 的，用改写前的 Last-Modified 回填，
 * 这样被改写的旧版本仍按原来的时间排序（服务端按大小写不敏感读取该键）。
 */
export function rewriteMetadata(head) {
  const metadata = { ...(head?.metadata ?? {}) }
  if (!Object.keys(metadata).some(name => name.toLowerCase() === 'createdat')) {
    const uploaded = head?.lastModified ? new Date(head.lastModified) : null
    if (!uploaded || Number.isNaN(uploaded.getTime()))
      throw new Error('无法确定版本原上传时间（HEAD 未返回 Last-Modified），拒绝改写')
    metadata.createdat = uploaded.toISOString()
  }
  return metadata
}

/** 输入必须与目标桶名逐字一致（只去掉首尾空白）；空桶名永远不通过。 */
export function isApplyConfirmed(answer, bucket) {
  return typeof answer === 'string' && bucket.length > 0 && answer.trim() === bucket
}

async function confirmApply(r2, args) {
  console.log('[apply] 即将改写版本 JSON 并删除对象，此操作不可撤销：')
  console.log(`[apply]   桶：${r2.bucket}`)
  console.log(`[apply]   端点：${r2.endpoint}`)
  if (args.browser)
    console.log(`[apply]   范围：Browser ${args.browser}`)
  else
    console.log('[apply]   范围：桶内全部 Browser')

  let answer = args['confirm-bucket']
  if (answer === undefined || answer === 'true') {
    if (!process.stdin.isTTY)
      throw new Error('--apply 需要确认目标桶：非交互环境请加 --confirm-bucket <桶名>')
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      answer = await rl.question('[apply] 输入桶名以确认：')
    }
    finally {
      rl.close()
    }
  }
  if (!isApplyConfirmed(answer, r2.bucket))
    throw new Error(`桶名确认不一致（目标桶为 ${r2.bucket}），未做任何修改`)
}

function selfTest() {
  const versions = [
    { version: 'v1', files: { '.proxy-core/config.json': { hash: 'aa', size: 1 }, 'Default/Cookies': { hash: 'bb', size: 2 } } },
    { version: 'v2', files: { '.proxy-core/config.json': { hash: 'cc', size: 1 }, 'Default/Prefs': { hash: 'aa', size: 1 } } },
    { version: 'v3', files: { 'Default/Cookies': { hash: 'bb', size: 2 } } },
  ]
  const plan = planBrowserCleanup(versions)
  const ok = plan.findings.length === 2
    && plan.rewritten.map(v => v.version).join() === 'v1,v2'
    && !('.proxy-core/config.json' in plan.rewritten[0].files)
    // aa 仍被 v2 的 Default/Prefs 引用，不可删；cc 只被代理条目引用
    && plan.deletableHashes.join() === 'cc'
    && isProxyCorePath('./.proxy-core/x') && !isProxyCorePath('Default/proxy-core')
    // 桶名逐字一致才算确认
    && isApplyConfirmed(' mb-browsers\n', 'mb-browsers') && !isApplyConfirmed('mb-browser', 'mb-browsers')
    && !isApplyConfirmed('y', 'mb-browsers') && !isApplyConfirmed(undefined, 'mb-browsers') && !isApplyConfirmed('', '')
    // 已有 createdat 原样保留（连同其他键）；没有则用 Last-Modified 回填；都没有则拒绝
    && JSON.stringify(rewriteMetadata({ metadata: { createdat: '2026-01-01T00:00:00.000Z', x: '1' }, lastModified: 'Tue, 02 Jun 2026 00:00:00 GMT' }))
    === JSON.stringify({ createdat: '2026-01-01T00:00:00.000Z', x: '1' })
    && rewriteMetadata({ metadata: {}, lastModified: 'Tue, 02 Jun 2026 00:00:00 GMT' }).createdat === '2026-06-02T00:00:00.000Z'
    && (() => {
      try {
        rewriteMetadata({ metadata: {}, lastModified: null })
        return false
      }
      catch {
        return true
      }
    })()
  console.log(ok ? '[self-test] ok' : '[self-test] FAILED', JSON.stringify(plan.deletableHashes))
  process.exit(ok ? 0 : 1)
}

function objectKey(browserId, hash) {
  const h = hash.toLowerCase()
  return `browsers/${browserId}/sync/objects/${h.slice(0, 2)}/${h.slice(2, 4)}/${h}`
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args['self-test'])
    return selfTest()
  const apply = args.apply === 'true'
  const r2 = createR2Client()
  if (apply)
    await confirmApply(r2, args)

  const browserIds = args.browser
    ? [args.browser]
    : (await r2.list('browsers/', '/')).prefixes.map(p => p.slice('browsers/'.length, -1))

  const report = { generatedAt: new Date().toISOString(), apply, browsers: [] }
  for (const browserId of browserIds) {
    const { keys } = await r2.list(`browsers/${browserId}/sync/versions/`)
    const versions = []
    for (const key of keys.filter(k => k.endsWith('.json')))
      versions.push({ key, ...(await r2.getJson(key)) })
    const plan = planBrowserCleanup(versions)
    if (plan.findings.length === 0)
      continue
    const snapshots = (await r2.list(`browsers/${browserId}/snapshots/`)).keys
    const entry = {
      browserId,
      versions: [...new Set(plan.findings.map(f => f.version))],
      findings: plan.findings,
      deletableObjects: plan.deletableHashes.length,
      // 无法原地改写：等下一次新客户端全量上传替换，快照过期或手动删除
      bundleKey: `browsers/${browserId}/bundle.tar.gz`,
      snapshotKeys: snapshots,
    }
    report.browsers.push(entry)
    console.log(`[audit] ${browserId}: ${plan.findings.length} 条 .proxy-core 条目 / ${entry.versions.length} 个版本，可删对象 ${plan.deletableHashes.length}，快照 ${snapshots.length}`)

    if (apply) {
      for (const version of plan.rewritten) {
        const { key, ...body } = version
        await r2.putJson(key, body, rewriteMetadata(await r2.headMeta(key)))
      }
      for (const hash of plan.deletableHashes)
        await r2.del(objectKey(browserId, hash))
      console.log(`[apply] ${browserId}: 改写 ${plan.rewritten.length} 个版本，删除 ${plan.deletableHashes.length} 个对象`)
    }
  }

  if (report.browsers.length === 0)
    console.log('[audit] 未发现 .proxy-core 条目')
  else if (!apply)
    console.log('[audit] dry-run：未做任何修改。确认后加 --apply；无论是否清理，请轮换清单中代理节点的凭据。')
  if (args.out) {
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`)
    console.log(`[audit] 报告已写入 ${args.out}`)
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
