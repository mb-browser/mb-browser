#!/usr/bin/env node
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { bootstrap } from './bootstrap.js'
import { deployAdmin, parseSameOriginProxyEnv } from './deploy-admin.js'
import { deployCheck } from './deploy-check.js'
import { putSecrets } from './put-secrets.js'
import { putLicenseSecrets } from './put-license-secrets.js'
import { readValueFromEnvOrStdin } from './secret-io.js'
import { parseSecretFlags } from './secret-plan.js'
import { MissingAccountIdError, whoami } from './wrangler.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '../../..')
const apiCwd = resolve(repoRoot, 'apps/api')
const adminCwd = resolve(repoRoot, 'apps/admin')

const command = process.argv[2]

async function main() {
  switch (command) {
    case 'whoami': {
      const result = await whoami(apiCwd)
      console.log(result.stdout)
      break
    }
    case 'bootstrap': {
      const result = await bootstrap(apiCwd)
      for (const msg of result.messages)
        console.log(msg)
      if (!result.authenticated)
        process.exit(1)
      break
    }
    case 'deploy-check': {
      const result = await deployCheck(apiCwd)
      for (const msg of result.messages)
        console.log(msg)
      if (!result.ok)
        process.exit(1)
      break
    }
    case 'put-secrets': {
      const flags = parseSecretFlags(process.argv.slice(3))
      if (flags.positional.length > 0) {
        // 不再接受 argv 传密钥（会进 shell 历史与进程列表）
        console.error('put-secrets no longer accepts CONFIG_ENCRYPTION_KEY as an argument (it leaks into shell history).')
        console.error('Use: CONFIG_ENCRYPTION_KEY=... pnpm cf:put-secrets   or   pnpm cf:put-secrets < key.txt')
        console.error('If you passed it before, clear it from your shell history.')
        process.exit(1)
      }
      const result = await putSecrets(apiCwd, {
        readConfigEncryptionKey: () => readValueFromEnvOrStdin('CONFIG_ENCRYPTION_KEY'),
        initialAdminPassword: process.env.INITIAL_ADMIN_PASSWORD,
        proxySharedSecret: process.env.PROXY_SHARED_SECRET,
        rotate: flags.rotate,
        yes: flags.yes,
      })
      for (const msg of result.messages)
        console.log(msg)
      if (!result.ok)
        process.exit(1)
      break
    }
    case 'put-license-secrets': {
      const flags = parseSecretFlags(process.argv.slice(3))
      if (flags.positional.length > 0) {
        console.error(`Unexpected argument(s): ${flags.positional.join(' ')}`)
        process.exit(1)
      }
      const result = await putLicenseSecrets(apiCwd, process.env, { rotate: flags.rotate, yes: flags.yes })
      for (const msg of result.messages)
        console.log(msg)
      if (!result.ok)
        process.exit(1)
      break
    }
    case 'deploy-admin': {
      const apiBaseUrl = process.argv[3]
      const projectName = process.argv[4]
      const branch = process.argv[5]
      let sameOriginProxy: boolean
      try {
        sameOriginProxy = parseSameOriginProxyEnv(process.env.SAME_ORIGIN_PROXY)
      }
      catch (err) {
        console.error(err instanceof Error ? err.message : String(err))
        process.exit(1)
      }
      const result = await deployAdmin(repoRoot, adminCwd, {
        apiBaseUrl: apiBaseUrl ?? '',
        projectName,
        projectNameEnv: process.env.MB_ADMIN_PAGES_PROJECT,
        branch,
        sameOriginProxy,
        proxySharedSecret: process.env.PROXY_SHARED_SECRET,
      })
      for (const msg of result.messages)
        console.log(msg)
      if (!result.ok)
        process.exit(1)
      break
    }
    default:
      console.error('Usage: mb-wrangler <whoami|bootstrap|deploy-check|put-secrets|put-license-secrets|deploy-admin>')
      console.error('  put-secrets [--rotate NAME] [--yes]          — CONFIG_ENCRYPTION_KEY from env or stdin; optional env INITIAL_ADMIN_PASSWORD / PROXY_SHARED_SECRET; existing secrets are skipped')
      console.error('  put-license-secrets [--rotate NAME] [--yes]  — ADR-022 KEK / pepper / signing key; existing secrets are skipped')
      console.error('  deploy-admin <API_BASE_URL> [PAGES_PROJECT] [BRANCH]   (PAGES_PROJECT falls back to env MB_ADMIN_PAGES_PROJECT, then name in apps/admin/wrangler.toml; env SAME_ORIGIN_PROXY=0 → direct Worker; env PROXY_SHARED_SECRET → forward real client IPs)')
      process.exit(1)
  }
}

main().catch((err) => {
  // 账户 ID 只来自环境变量，缺失时给出可操作的提示而不是堆栈
  if (err instanceof MissingAccountIdError)
    console.error(err.message)
  else
    console.error(err)
  process.exit(1)
})
