#!/usr/bin/env node
/**
 * 规模压测：真实 mihomo + core `startProxyCore`。
 *
 * 目的：
 * - N=10/20 并发启动/停止，测量启动时延、进程 RSS/CPU、端口数；
 * - 每实例经节点访问 https://ipinfo.io/json，另做 512 KiB 下载估算带宽；
 * - stop 后验证 mihomo 进程 0、端口全关、配置目录全删，并验证 stop 幂等。
 *
 * 安全：只读取本地 fixture 的 `link` 用于启动内核；输出不包含 link / UUID /
 * 节点主机名。证据写入 test-results/（已忽略）。
 *
 * 用法：
 *   node scripts/scale-stress.mjs --sizes 10,20
 *   node scripts/scale-stress.mjs --sizes 20 --node test-results/proxy-node.json
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { cpus, platform, release, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const isWin = platform() === 'win32'
const MIHOMO_BIN = join(repoRoot, 'apps', 'desktop', 'vendor', 'proxy-core', isWin ? 'mihomo.exe' : 'mihomo')

function parseArgs(argv) {
  const args = { sizes: [10, 20], node: 'test-results/proxy-node.json', out: 'test-results/scale-stress' }
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (key === '--sizes') {
      args.sizes = String(argv[++i] ?? '').split(',').map(v => Number.parseInt(v, 10)).filter(n => Number.isFinite(n) && n > 0)
    }
    else if (key === '--node') {
      args.node = argv[++i]
    }
    else if (key === '--out') {
      args.out = argv[++i]
    }
  }
  return args
}

function log(message, ctx) {
  const suffix = ctx === undefined ? '' : ` ${JSON.stringify(ctx)}`
  console.log(`[scale-stress] ${message}${suffix}`)
}

function sleep(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

function maskIp(ip) {
  if (typeof ip !== 'string')
    return null
  if (ip.includes(':'))
    return ip.split(':').slice(0, 2).join(':') + ':…'
  const parts = ip.split('.')
  if (parts.length !== 4)
    return 'masked'
  return `${parts[0]}.${parts[1]}.x.x`
}

/** 列出 mihomo 进程：[{id, rss, private, cpuSeconds, handles}] */
function listMihomoProcesses() {
  if (!isWin) {
    try {
      const out = execFileSync('ps', ['-eo', 'pid=,rss=,times=,comm='], { encoding: 'utf8', timeout: 10_000 })
      return out.split('\n')
        .filter(line => /mihomo\s*$/.test(line))
        .map((line) => {
          const [pid, rssKb, times, ...rest] = line.trim().split(/\s+/)
          const seconds = String(times).split(':').reduce((acc, part) => acc * 60 + Number(part), 0)
          return { id: Number(pid), rss: Number(rssKb) * 1024, private: null, cpuSeconds: seconds, handles: null, command: rest.join(' ') }
        })
    }
    catch {
      return []
    }
  }
  try {
    const script = 'Get-Process -Name mihomo -ErrorAction SilentlyContinue | '
      + 'Select-Object Id,WorkingSet64,PrivateMemorySize64,CPU,Handles,CommandLine | ConvertTo-Json -Compress'
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
    }).trim()
    if (!out)
      return []
    const parsed = JSON.parse(out)
    const rows = Array.isArray(parsed) ? parsed : [parsed]
    return rows.map(row => ({
      id: Number(row.Id),
      rss: Number(row.WorkingSet64 ?? 0),
      private: Number(row.PrivateMemorySize64 ?? 0),
      cpuSeconds: Number(row.CPU ?? 0),
      handles: Number(row.Handles ?? 0),
      command: typeof row.CommandLine === 'string' ? row.CommandLine : '',
    }))
  }
  catch {
    return []
  }
}

/** 清理本仓库历史压测遗留的 mihomo（只匹配 scale-stress 命令行，避免误杀他人进程）。 */
function cleanupStaleTestProcesses() {
  if (!isWin)
    return []
  try {
    const script = "Get-CimInstance Win32_Process -Filter \"Name='mihomo.exe'\" | "
      + "Where-Object { $_.CommandLine -like '*test-results*scale-stress*' } | "
      + 'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $_.ProcessId }'
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    }).trim()
    return out ? out.split(/\s+/).filter(Boolean).map(Number) : []
  }
  catch {
    return []
  }
}

function cpuCount() {
  return Math.max(1, cpus().length)
}

/** netstat 解析 LISTENING 行，返回按 local port 的监听集合。 */
function listListeningTcp() {
  try {
    const out = execFileSync(isWin ? 'netstat' : 'ss', isWin ? ['-ano', '-p', 'TCP'] : ['-ltnp'], {
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
    })
    const entries = []
    for (const line of out.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed.toUpperCase().includes('LISTEN'))
        continue
      const cols = trimmed.split(/\s+/)
      // Windows: TCP 127.0.0.1:1234 0.0.0.0:0 LISTENING 4321
      // Linux(ss): LISTEN 0 128 127.0.0.1:1234 0.0.0.0:* users:(("mihomo",pid=4321,...))
      const local = isWin ? cols[1] : cols[3]
      const pid = isWin ? cols[4] : (/pid=(\d+)/.exec(trimmed)?.[1])
      const port = Number(String(local).split(':').pop())
      if (Number.isFinite(port))
        entries.push({ port, pid: Number(pid) || null })
    }
    return entries
  }
  catch {
    return []
  }
}

function isPortOpen(port, timeoutMs = 300) {
  return new Promise((resolvePromise) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    const done = (value) => {
      socket.destroy()
      resolvePromise(value)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

function summarize(values) {
  if (values.length === 0)
    return null
  const sorted = [...values].sort((a, b) => a - b)
  const at = p => sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1))]
  return {
    count: sorted.length,
    min: sorted[0],
    p50: at(0.5),
    p95: at(0.95),
    max: sorted.at(-1),
    sum: sorted.reduce((a, b) => a + b, 0),
  }
}

function snapshotProcesses(label) {
  const processes = listMihomoProcesses()
  return {
    label,
    at: new Date().toISOString(),
    count: processes.length,
    rssTotal: processes.reduce((acc, p) => acc + p.rss, 0),
    rssMin: processes.length ? Math.min(...processes.map(p => p.rss)) : null,
    rssMax: processes.length ? Math.max(...processes.map(p => p.rss)) : null,
    rssAvg: processes.length ? Math.round(processes.reduce((acc, p) => acc + p.rss, 0) / processes.length) : null,
    cpuSecondsTotal: processes.reduce((acc, p) => acc + p.cpuSeconds, 0),
    handlesTotal: processes.reduce((acc, p) => acc + (p.handles ?? 0), 0),
    handlesMax: processes.length ? Math.max(...processes.map(p => p.handles ?? 0)) : null,
    ids: processes.map(p => p.id),
  }
}

/** 采样器：按 interval 采 mihomo 聚合指标。 */
function startSampler(intervalMs = 500) {
  const samples = []
  let stopped = false
  const tick = () => {
    if (stopped)
      return
    const snap = snapshotProcesses('sampling')
    samples.push(snap)
  }
  tick()
  const timer = setInterval(tick, intervalMs)
  return {
    stop() {
      stopped = true
      clearInterval(timer)
      tick()
      return samples
    },
  }
}

async function fetchJsonThrough(proxyFetch, url, proxy, timeoutMs) {
  const t0 = Date.now()
  try {
    const response = await proxyFetch(url, proxy, {
      timeoutMs,
      connectTimeoutMs: Math.min(timeoutMs, 20_000),
      retries: 1,
      headers: { accept: 'application/json', 'user-agent': 'mb-browser-scale-stress/1.0' },
    })
    const text = await response.text()
    let body = null
    try {
      body = JSON.parse(text)
    }
    catch {
      body = null
    }
    return { ok: response.ok, status: response.status, ms: Date.now() - t0, body }
  }
  catch (error) {
    return { ok: false, status: null, ms: Date.now() - t0, error: String(error?.message ?? error).slice(0, 300) }
  }
}

async function fetchBytesThrough(proxyFetch, url, proxy, timeoutMs) {
  const t0 = Date.now()
  try {
    const response = await proxyFetch(url, proxy, {
      timeoutMs,
      connectTimeoutMs: Math.min(timeoutMs, 20_000),
      retries: 1,
      headers: { 'user-agent': 'mb-browser-scale-stress/1.0' },
    })
    const buffer = await response.arrayBuffer()
    return { ok: response.ok, status: response.status, bytes: buffer.byteLength, ms: Date.now() - t0 }
  }
  catch (error) {
    return { ok: false, status: null, bytes: 0, ms: Date.now() - t0, error: String(error?.message ?? error).slice(0, 300) }
  }
}

async function runOne({ n, runRoot, node, startProxyCore, fetchThroughProxy }) {
  const startedAt = new Date().toISOString()
  // 自愈：上一轮异常退出可能在 test-results 下留下 mihomo；先清理再测。
  const staleCleaned = cleanupStaleTestProcesses()
  if (staleCleaned.length > 0)
    log(`cleaned ${staleCleaned.length} stale test mihomo process(es) before N=${n}`, { pids: staleCleaned })

  const baseline = snapshotProcesses('baseline')
  log(`N=${n} baseline`, { mihomoProcesses: baseline.count, rssTotal: baseline.rssTotal })
  // 压测要求干净基线：任何 mihomo（含他人常驻）都会污染进程/端口计数，宁可中止。
  if (baseline.count > 0)
    throw new Error(`baseline contaminated: ${baseline.count} mihomo process(es) already running`)

  const dirs = Array.from({ length: n }, (_, i) => join(runRoot, String(i)))
  const handles = []
  const startResults = []
  const startSamplerHandle = startSampler(300)

  // 并发启动：全部同时进入 startProxyCore（DoH 预检、端口分配、spawn、就绪探测）
  const startWall0 = Date.now()
  await Promise.all(Array.from({ length: n }, async (_, i) => {
    const t0 = Date.now()
    try {
      const handle = await startProxyCore({
        bin: MIHOMO_BIN,
        dir: dirs[i],
        // 只传 link；任何字段都不打印
        profile: { protocol: 'vless', link: node.link },
      })
      handles.push({ index: i, handle })
      startResults.push({ index: i, ok: true, ms: Date.now() - t0, port: handle.port, pid: handle.pid })
    }
    catch (error) {
      startResults.push({ index: i, ok: false, ms: Date.now() - t0, error: String(error?.message ?? error).slice(0, 300) })
    }
  }))
  const startWallMs = Date.now() - startWall0
  handles.sort((a, b) => a.index - b.index)
  const startedSamples = startSamplerHandle.stop()
  log(`N=${n} start`, {
    ok: startResults.filter(r => r.ok).length,
    fail: startResults.filter(r => !r.ok).length,
    wallMs: startWallMs,
  })

  const listeningAfterStart = listListeningTcp()
  const portsAfterStart = startedSamples.at(-1)?.count ?? 0
  const readySnapshot = snapshotProcesses('ready')
  const samplePorts = await Promise.all(startResults.filter(r => r.ok).map(async r => ({ port: r.port, open: await isPortOpen(r.port) })))
  const portsOpenAfterStart = samplePorts.filter(p => p.open).length
  const portsListeningAfterStart = samplePorts.filter(p => listeningAfterStart.some(e => e.port === p.port)).length

  // 流量阶段：ipinfo 并发；再 512 KiB 下载估算带宽
  const ipinfoSampler = startSampler(500)
  const proxyFetch = fetchThroughProxy
  const traffic0 = Date.now()
  const traffic = await Promise.all(startResults.filter(r => r.ok).map(async (r) => {
    const proxy = { server: `http://127.0.0.1:${r.port}` }
    const result = await fetchJsonThrough(proxyFetch, 'https://ipinfo.io/json', proxy, 30_000)
    return {
      index: r.index,
      port: r.port,
      ok: result.ok,
      status: result.status,
      ms: result.ms,
      country: result.body?.country ?? null,
      org: typeof result.body?.org === 'string' ? result.body.org.slice(0, 80) : null,
      egressIpMasked: maskIp(result.body?.ip),
      error: result.error ?? null,
    }
  }))
  const trafficWallMs = Date.now() - traffic0
  const ipinfoSamples = ipinfoSampler.stop()

  const bandwidthSampler = startSampler(500)
  const bandwidth0 = Date.now()
  const bandwidth = await Promise.all(startResults.filter(r => r.ok).map(async (r) => {
    const proxy = { server: `http://127.0.0.1:${r.port}` }
    const result = await fetchBytesThrough(proxyFetch, 'https://speed.cloudflare.com/__down?bytes=524288', proxy, 40_000)
    return { index: r.index, port: r.port, ...result }
  }))
  const bandwidthWallMs = Date.now() - bandwidth0
  const bandwidthSamples = bandwidthSampler.stop()

  const direct = await fetchJsonThrough(proxyFetch, 'https://ipinfo.io/json', null, 20_000).catch(error => ({
    ok: false,
    error: String(error?.message ?? error),
  }))

  // 合并流量期采样（ipinfo + bandwidth）
  const trafficSamples = [...ipinfoSamples, ...bandwidthSamples]
  const peakTraffic = trafficSamples.reduce((acc, s) => {
    if (!acc)
      return s
    return {
      ...acc,
      rssTotal: Math.max(acc.rssTotal, s.rssTotal),
      rssMax: Math.max(acc.rssMax ?? 0, s.rssMax ?? 0) || null,
      cpuSecondsTotal: Math.max(acc.cpuSecondsTotal, s.cpuSecondsTotal),
      handlesTotal: Math.max(acc.handlesTotal, s.handlesTotal),
      count: Math.max(acc.count, s.count),
    }
  }, null)
  const trafficBeganAt = ipinfoSamples[0]?.at
  const trafficEndedAt = bandwidthSamples.at(-1)?.at
  const trafficDurationSec = Math.max(
    0.001,
    (Date.parse(trafficEndedAt ?? new Date().toISOString()) - Date.parse(trafficBeganAt ?? new Date().toISOString())) / 1000,
  )
  const cpuDeltaSeconds = peakTraffic && readySnapshot ? Math.max(0, peakTraffic.cpuSecondsTotal - readySnapshot.cpuSecondsTotal) : null
  const cpuPercentOfOneCore = cpuDeltaSeconds == null ? null : (cpuDeltaSeconds / trafficDurationSec) * 100
  const cpuPercentOfHost = cpuPercentOfOneCore == null ? null : (cpuPercentOfOneCore / cpuCount()) * 100

  // 停止：并发 stop，计时
  const stopWall0 = Date.now()
  const stopResults = await Promise.all(handles.map(async ({ index, handle }) => {
    const t0 = Date.now()
    try {
      await handle.stop()
      return { index, ms: Date.now() - t0, ok: true }
    }
    catch (error) {
      return { index, ms: Date.now() - t0, ok: false, error: String(error?.message ?? error).slice(0, 300) }
    }
  }))
  const stopWallMs = Date.now() - stopWall0
  // 等待进程/端口收敛（taskkill 已等 exit，再留一点余量）
  await sleep(1_000)

  const afterStopProcesses = snapshotProcesses('after-stop')
  const portsAfterStop = await Promise.all(startResults.filter(r => r.ok).map(async r => ({ port: r.port, open: await isPortOpen(r.port) })))
  const dirsAfterStop = dirs.map((dir, i) => ({ index: i, present: existsSync(dir) }))

  // 幂等：第二次 stop 不应报错、不应重建目录/进程
  const secondStop = await Promise.all(handles.map(async ({ index, handle }) => {
    try {
      await handle.stop()
      return { index, ok: true }
    }
    catch (error) {
      return { index, ok: false, error: String(error?.message ?? error).slice(0, 300) }
    }
  }))
  await sleep(300)
  const afterSecondStop = {
    processes: snapshotProcesses('after-second-stop'),
    ports: await Promise.all(startResults.filter(r => r.ok).map(async r => ({ port: r.port, open: await isPortOpen(r.port) }))),
    dirs: dirs.map((dir, i) => ({ index: i, present: existsSync(dir) })),
  }
  log(`N=${n} stop`, { wallMs: stopWallMs, processes: afterStopProcesses.count })

  const startOk = startResults.filter(r => r.ok).length
  const trafficOk = traffic.filter(r => r.ok).length
  const bandwidthOk = bandwidth.filter(r => r.ok).length
  const leak = {
    processesRemaining: afterStopProcesses.count,
    portsStillOpen: portsAfterStop.filter(p => p.open).length,
    dirsStillPresent: dirsAfterStop.filter(d => d.present).length,
    afterSecondStop: {
      processesRemaining: afterSecondStop.processes.count,
      portsStillOpen: afterSecondStop.ports.filter(p => p.open).length,
      dirsStillPresent: afterSecondStop.dirs.filter(d => d.present).length,
      errors: secondStop.filter(r => !r.ok).length,
    },
  }
  leak.clean = leak.processesRemaining === 0
    && leak.portsStillOpen === 0
    && leak.dirsStillPresent === 0
    && leak.afterSecondStop.processesRemaining === 0
    && leak.afterSecondStop.portsStillOpen === 0
    && leak.afterSecondStop.dirsStillPresent === 0
    && leak.afterSecondStop.errors === 0

  return {
    n,
    startedAt,
    finishedAt: new Date().toISOString(),
    staleCleaned,
    binary: { name: isWin ? 'mihomo.exe' : 'mihomo', version: process.env.MB_SCALE_MIHOMO_VERSION ?? null },
    start: {
      ok: startOk,
      fail: startResults.filter(r => !r.ok).length,
      perInstanceMs: summarize(startResults.map(r => r.ms)),
      wallMs: startWallMs,
      failures: startResults.filter(r => !r.ok),
      samples: startedSamples.map(s => ({ at: s.at, count: s.count, rssTotal: s.rssTotal, cpuSecondsTotal: s.cpuSecondsTotal })),
    },
    ports: {
      allocated: startOk,
      openAfterStart: portsOpenAfterStart,
      listeningAfterStart: portsListeningAfterStart,
      uniqueAllocated: new Set(startResults.filter(r => r.ok).map(r => r.port)).size,
    },
    resources: {
      baseline,
      ready: readySnapshot,
      peakDuringTraffic: peakTraffic,
      afterStop: afterStopProcesses,
      trafficDurationSec,
      cpuDeltaSeconds,
      cpuPercentOfOneCore,
      cpuPercentOfHost,
      samplesDuringTraffic: trafficSamples.map(s => ({
        at: s.at,
        count: s.count,
        rssTotal: s.rssTotal,
        rssAvg: s.rssAvg,
        cpuSecondsTotal: s.cpuSecondsTotal,
        handlesTotal: s.handlesTotal,
      })),
    },
    traffic: {
      target: 'https://ipinfo.io/json',
      ok: trafficOk,
      fail: traffic.filter(r => !r.ok).length,
      latencyMs: summarize(traffic.map(r => r.ms)),
      wallMs: trafficWallMs,
      countries: [...new Set(traffic.map(r => r.country).filter(Boolean))],
      orgs: [...new Set(traffic.map(r => r.org).filter(Boolean))],
      egressIpsMasked: [...new Set(traffic.map(r => r.egressIpMasked).filter(Boolean))],
      perInstance: traffic,
      direct: direct
        ? {
            ok: direct.ok,
            status: direct.status ?? null,
            ms: direct.ms ?? null,
            country: direct.body?.country ?? null,
            egressIpMasked: maskIp(direct.body?.ip),
            error: direct.error ?? null,
          }
        : null,
    },
    bandwidth: {
      target: 'https://speed.cloudflare.com/__down?bytes=524288',
      ok: bandwidthOk,
      fail: bandwidth.filter(r => !r.ok).length,
      wallMs: bandwidthWallMs,
      totalBytes: bandwidth.reduce((acc, r) => acc + (r.bytes ?? 0), 0),
      perInstanceMbps: bandwidth
        .filter(r => r.ok && r.ms > 0)
        .map(r => ({ index: r.index, mbps: Number(((r.bytes * 8) / (r.ms / 1000) / 1_000_000).toFixed(3)) })),
      aggregateMbps: (() => {
        const totalBytes = bandwidth.reduce((acc, r) => acc + (r.bytes ?? 0), 0)
        const slowestMs = Math.max(1, ...bandwidth.map(r => r.ms ?? 1))
        return Number(((totalBytes * 8) / (slowestMs / 1000) / 1_000_000).toFixed(3))
      })(),
      perInstance: bandwidth,
    },
    stop: {
      wallMs: stopWallMs,
      perInstanceMs: summarize(stopResults.map(r => r.ms)),
      failures: stopResults.filter(r => !r.ok),
      processesRemaining: afterStopProcesses.count,
      portsStillOpen: portsAfterStop.filter(p => p.open).length,
      dirsStillPresent: dirsAfterStop.filter(d => d.present).length,
      idempotentSecondStop: {
        errors: secondStop.filter(r => !r.ok).length,
        processesRemaining: afterSecondStop.processes.count,
        portsStillOpen: afterSecondStop.ports.filter(p => p.open).length,
        dirsStillPresent: afterSecondStop.dirs.filter(d => d.present).length,
      },
    },
    leak,
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const nodePath = resolve(repoRoot, args.node)
  if (!existsSync(nodePath))
    throw new Error(`node fixture not found: ${nodePath}`)
  const node = JSON.parse(readFileSync(nodePath, 'utf8'))
  if (typeof node.link !== 'string' || !node.link.startsWith('vless://'))
    throw new Error('node fixture must contain a vless link')
  if (!existsSync(MIHOMO_BIN))
    throw new Error(`mihomo binary not found: ${MIHOMO_BIN}`)
  const coreProxyCorePath = join(repoRoot, 'packages', 'core', 'dist', 'browser', 'proxy-core.js')
  const coreProxyFetchPath = join(repoRoot, 'packages', 'core', 'dist', 'geo', 'proxy-fetch.js')
  if (!existsSync(coreProxyCorePath) || !existsSync(coreProxyFetchPath))
    throw new Error('core dist missing; run `pnpm --filter @mb-browser/core build` first')

  const { startProxyCore } = await import(`file://${coreProxyCorePath.replace(/\\/g, '/')}`)
  const { fetchThroughProxy } = await import(`file://${coreProxyFetchPath.replace(/\\/g, '/')}`)

  const outDir = resolve(repoRoot, args.out)
  mkdirSync(outDir, { recursive: true })
  const runId = new Date().toISOString().replace(/[:.]/g, '-')
  const runRoot = join(outDir, 'runtime', runId)

  let mihomoVersion = null
  try {
    mihomoVersion = execFileSync(MIHOMO_BIN, ['-v'], { encoding: 'utf8', timeout: 10_000, windowsHide: true }).split('\n')[0]?.trim() ?? null
  }
  catch {}

  const report = {
    tool: 'scripts/scale-stress.mjs',
    runId,
    platform: { os: platform(), release: release(), arch: process.arch, cpus: cpuCount(), totalMemBytes: totalmem(), node: process.version },
    binary: { path: 'apps/desktop/vendor/proxy-core/mihomo', version: mihomoVersion },
    fixture: { path: args.node, protocol: node.link.slice(0, node.link.indexOf(':')), fieldsRedacted: ['link', 'uuid', 'server', 'sni'] },
    runs: [],
  }

  try {
    for (const n of args.sizes) {
      const oneRunRoot = join(runRoot, `n${n}`)
      rmSync(oneRunRoot, { recursive: true, force: true })
      mkdirSync(oneRunRoot, { recursive: true })
      const result = await runOne({ n, runRoot: oneRunRoot, node, startProxyCore, fetchThroughProxy })
      report.runs.push(result)
      // 每档立即落盘，失败也保留已完成数据
      writeFileSync(join(outDir, 'latest.json'), `${JSON.stringify(report, null, 2)}\n`)
      writeFileSync(join(outDir, `run-n${n}-${runId}.json`), `${JSON.stringify(result, null, 2)}\n`)
      log(`N=${n} done`, {
        startOk: result.start.ok,
        trafficOk: result.traffic.ok,
        clean: result.leak.clean,
      })
      await sleep(1_500)
    }
  }
  finally {
    const leftovers = snapshotProcesses('final')
    // 记录后再清理，既保留泄漏证据，也不把测试进程留在机器上。
    const cleaned = leftovers.count > 0 ? cleanupStaleTestProcesses() : []
    const afterCleanup = snapshotProcesses('final-after-cleanup')
    report.final = {
      at: new Date().toISOString(),
      mihomoProcesses: leftovers.count,
      pids: leftovers.ids,
      portsListening: listListeningTcp().filter(e => leftovers.ids.includes(e.pid)).length,
      cleanedAfterRun: cleaned,
      afterCleanup: { mihomoProcesses: afterCleanup.count },
    }
    writeFileSync(join(outDir, 'latest.json'), `${JSON.stringify(report, null, 2)}\n`)
    if (leftovers.count > 0) {
      console.error(`[scale-stress] WARNING: ${leftovers.count} mihomo process(es) remained after run: ${leftovers.ids.join(',')}`)
      process.exitCode = 1
    }
  }

  const summary = report.runs.map(run => ({
    n: run.n,
    startMs: { p50: run.start.perInstanceMs?.p50, p95: run.start.perInstanceMs?.p95, max: run.start.perInstanceMs?.max, wall: run.start.wallMs },
    rssReadyTotalMB: Math.round((run.resources.ready?.rssTotal ?? 0) / 1024 / 1024),
    rssPeakTotalMB: Math.round((run.resources.peakDuringTraffic?.rssTotal ?? 0) / 1024 / 1024),
    rssPerInstanceMB: Number((((run.resources.peakDuringTraffic?.rssAvg ?? run.resources.ready?.rssAvg ?? 0) / 1024 / 1024)).toFixed(1)),
    cpuPercentOfOneCore: run.resources.cpuPercentOfOneCore == null ? null : Number(run.resources.cpuPercentOfOneCore.toFixed(1)),
    trafficOk: `${run.traffic.ok}/${run.n}`,
    trafficP50Ms: run.traffic.latencyMs?.p50 ?? null,
    trafficP95Ms: run.traffic.latencyMs?.p95 ?? null,
    aggregateMbps: run.bandwidth.aggregateMbps,
    stopMs: { p50: run.stop.perInstanceMs?.p50, max: run.stop.perInstanceMs?.max, wall: run.stop.wallMs },
    clean: run.leak.clean,
  }))
  console.log(JSON.stringify({ out: join(outDir, 'latest.json'), summary }, null, 2))
}

main().catch((error) => {
  console.error(`[scale-stress] FAILED: ${error?.stack ?? error}`)
  process.exitCode = 1
})