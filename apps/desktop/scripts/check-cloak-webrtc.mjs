#!/usr/bin/env node
/**
 * 回归：生产 CloakBrowser 必须没有可用的 ICE 候选（构建级禁用 WebRTC）。
 *
 * `--force-webrtc-ip-handling-policy` 只是纵深防御；Windows/macOS 的 stock
 * Chromium/Chrome 仍会发 STUN。本检查守住真正兜底的那一层：
 * 如果 CloakBrowser 未来版本重新启用 WebRTC，这里会失败，需要重新评估泄漏面。
 *
 * 用法：pnpm check:cloak-webrtc
 * 退出码：0 通过；1 有候选（泄漏风险）；2 未安装 CloakBrowser。
 */
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { binaryInfo } from 'cloakbrowser'
import { chromium } from 'playwright-core'

const info = binaryInfo()
if (!info.installed || !existsSync(info.binaryPath)) {
  console.error(`CloakBrowser binary not installed (version=${info.version || 'unknown'}).`)
  console.error('Launch the desktop app once or run `npx cloakbrowser update`, then retry.')
  process.exit(2)
}

const server = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  response.end('<!doctype html><meta charset="utf-8"><title>CloakBrowser WebRTC probe</title><p>probe</p>')
})
await new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(0, '127.0.0.1', resolve)
})
const address = server.address()
const port = typeof address === 'object' && address ? address.port : 0
const profile = await mkdtemp(join(tmpdir(), 'mb-cloak-webrtc-'))
let context

try {
  context = await chromium.launchPersistentContext(profile, {
    executablePath: info.binaryPath,
    headless: true,
    args: ['--no-proxy-server'],
    viewport: { width: 800, height: 600 },
    timeout: 60_000,
  })
  const page = context.pages()[0] ?? await context.newPage()
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded', timeout: 30_000 })
  const result = await page.evaluate(async () => {
    if (typeof RTCPeerConnection === 'undefined')
      return { supported: false, candidates: [], state: 'no-rtc' }
    const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:3478' }] })
    const candidates = []
    pc.onicecandidate = (event) => {
      if (event.candidate)
        candidates.push(event.candidate.candidate)
    }
    pc.createDataChannel('probe')
    await pc.setLocalDescription(await pc.createOffer())
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 5_000)
      const check = () => {
        if (pc.iceGatheringState === 'complete') {
          clearTimeout(timer)
          resolve()
        }
      }
      pc.addEventListener('icegatheringstatechange', check)
      check()
    })
    const state = pc.iceGatheringState
    pc.close()
    return { supported: true, candidates, state }
  })

  console.log(JSON.stringify({
    browser: info.version,
    binaryPath: info.binaryPath,
    webrtcSupported: result.supported,
    iceGatheringState: result.state,
    candidateCount: result.candidates.length,
    candidates: result.candidates,
  }, null, 2))

  if (result.supported && result.candidates.length > 0) {
    console.error('FAIL: CloakBrowser produced ICE candidates; WebRTC may bypass the per-Browser proxy.')
    process.exitCode = 1
  }
  else {
    console.log(result.supported ? 'OK: CloakBrowser produced 0 ICE candidates.' : 'OK: RTCPeerConnection is unavailable.')
  }
}
finally {
  if (context)
    await context.close().catch(() => {})
  await new Promise(resolve => server.close(resolve))
  await rm(profile, { recursive: true, force: true })
}