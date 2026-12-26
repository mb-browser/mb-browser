#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import {
  configureCoreLogging,
  getVersion,
  loginWithPassword,
  redactSettings,
} from '@mb-browser/core'
import { formatLogLine } from '@mb-browser/shared'
import {
  printBrowserConfigHelp,
  runBrowserConfigAudit,
  runBrowserConfigGet,
  runBrowserConfigSet,
} from './browser-config.js'
import {
  parseCliLicenseInput,
  printBrowserPackageHelp,
  runBrowserPackageExport,
} from './browser-package.js'
import {
  printBrowserMetadataHelp,
  printBrowserTagsHelp,
  runBrowserMetadataAudit,
  runBrowserMetadataGet,
  runBrowserMetadataSet,
  runBrowserTagsList,
} from './browser-metadata.js'
import { cliStore, createCliRuntime, loadCliSettings } from './cli-runtime.js'
import { flagValue, hasFlag, positionalFrom, splitIdList } from './flags.js'
import { helpText } from './help.js'

const argv = process.argv.slice(2)

// CLI 数据走 stdout；诊断日志统一走 stderr，避免污染 JSON 输出。
configureCoreLogging({
  sink: (record) => {
    try {
      process.stderr.write(`${formatLogLine(record)}\n`)
    }
    catch {
      // stderr 被关闭时忽略日志，不影响命令结果
    }
  },
})

/** 以 `--flag value` 形式带值的 flag 与位置参数解析见 `./flags.ts`（登记表同时是类型约束）。 */
function argsWithoutFlags(): string[] {
  return positionalFrom(argv)
}

function printHelp(): void {
  console.log(helpText(getVersion()))
}

async function main(): Promise<void> {
  const positional = argsWithoutFlags()
  const [command, sub, third] = positional
  const isAdminLogin = hasFlag(argv, 'admin')

  try {
    switch (command) {
      case 'version':
        console.log(getVersion())
        return
      case 'help':
      case undefined:
        printHelp()
        return
      case 'login':
        if (!sub) {
          console.error('Usage: mb-browser login <username> [--admin]')
          process.exitCode = 1
          return
        }
        {
          const password = process.env.API_PASSWORD ?? process.env.MB_PASSWORD
          if (!password) {
            console.error('Set API_PASSWORD or MB_PASSWORD in the environment')
            process.exitCode = 1
            return
          }
          const settings = loadCliSettings()
          const machineId = settings.machineId || randomUUID()
          if (!settings.machineId)
            cliStore.update({ machineId })
          const audience = isAdminLogin ? 'admin' : 'client'
          const session = await loginWithPassword(
            settings.apiBaseUrl,
            sub,
            password,
            audience,
            { clientType: 'cli', machineId },
          )
          // 会话写 cli-session.json（不与 Desktop 共用），并记住 audience 供 refresh 使用
          cliStore.setAudience(audience)
          const next = cliStore.update({
            accessToken: session.accessToken,
            refreshToken: session.refreshToken,
            accessTokenExpiresAt: session.expiresAt,
            username: sub,
          })
          console.log(JSON.stringify({
            ok: true,
            username: sub,
            audience: isAdminLogin ? 'admin' : 'client',
            expiresAt: next.accessTokenExpiresAt,
          }, null, 2))
          return
        }
      case 'logout':
        {
          // 撤销服务端会话（失败不阻塞），再清本地 CLI 会话
          const settings = loadCliSettings()
          if (settings.accessToken) {
            await createCliRuntime(settings).api.logout().catch((err) => {
              console.error(`Server logout failed (local session cleared anyway): ${err instanceof Error ? err.message : String(err)}`)
            })
          }
          cliStore.update({ accessToken: undefined, refreshToken: undefined, accessTokenExpiresAt: undefined })
          console.log(JSON.stringify({ ok: true }, null, 2))
          return
        }
      case 'settings':
        if (sub === 'show') {
          console.log(JSON.stringify(redactSettings(loadCliSettings()), null, 2))
          return
        }
        if (sub === 'set' && third) {
          const value = positional[3]
          if (!value) {
            console.error('Missing value')
            process.exitCode = 1
            return
          }
          if (third !== 'apiBaseUrl') {
            console.error(`Unknown settings key: ${third} (use apiBaseUrl; sign in via login)`)
            process.exitCode = 1
            return
          }
          // 与 settings show 共用脱敏，输出不含 token
          // 换了服务端地址，原会话的 token 不能再发往新地址
          const changed = loadCliSettings().apiBaseUrl.replace(/\/+$/, '') !== value.replace(/\/+$/, '')
          const next = cliStore.update(changed
            ? { apiBaseUrl: value, accessToken: undefined, refreshToken: undefined, accessTokenExpiresAt: undefined }
            : { apiBaseUrl: value })
          if (changed)
            console.error('apiBaseUrl changed: the CLI session was cleared, run `login` again.')
          console.log(JSON.stringify(redactSettings(next), null, 2))
          return
        }
        break
      case 'browsers':
        if (sub === 'export-package') {
          const browserId = third
          const outDir = flagValue(argv, 'out')
          if (!browserId || !outDir) {
            printBrowserPackageHelp()
            process.exitCode = 1
            return
          }
          const settings = loadCliSettings()
          if (!settings.accessToken) {
            console.error('Not signed in. Run: mb-browser login <username> --admin')
            process.exitCode = 1
            return
          }
          try {
            await runBrowserPackageExport({
              settings,
              browserId,
              outDir,
              browsersDir: flagValue(argv, 'browsers-dir'),
              license: parseCliLicenseInput(name => flagValue(argv, name)),
            })
          }
          catch (err) {
            console.error(err instanceof Error ? err.message : String(err))
            process.exitCode = 1
          }
          return
        }
        if (sub === 'owner') {
          const action = positional[3]
          const browserId = positional[4]
          const target = positional[5]
          if (action !== 'set' || !browserId || !target) {
            console.error('Usage: mb-browser browsers owner set <browserId> <userId|pool>')
            process.exitCode = 1
            return
          }
          const settings = loadCliSettings()
          if (!settings.accessToken) {
            console.error('Not signed in. Run: mb-browser login <username> --admin')
            process.exitCode = 1
            return
          }
          const { api } = createCliRuntime(settings)
          try {
            const result = await api.updateBrowserOwner(browserId, {
              ownerUserId: target === 'pool' ? null : target,
            })
            console.log(JSON.stringify(result, null, 2))
          }
          catch (err) {
            console.error(err instanceof Error ? err.message : String(err))
            process.exitCode = 1
          }
          return
        }
        if (sub === 'share' || sub === 'transfer') {
          const browserId = third
          const username = positional[3]
          if (!browserId || !username) {
            console.error(`Usage: mb-browser browsers ${sub} <browserId> <username>`)
            process.exitCode = 1
            return
          }
          const settings = loadCliSettings()
          if (!settings.accessToken) {
            console.error('Not signed in. Run: mb-browser login <username>')
            process.exitCode = 1
            return
          }
          const { api } = createCliRuntime(settings)
          try {
            const result = sub === 'share'
              ? await api.shareBrowser(browserId, { username })
              : await api.transferBrowser(browserId, { username })
            console.log(JSON.stringify(result, null, 2))
          }
          catch (err) {
            console.error(err instanceof Error ? err.message : String(err))
            process.exitCode = 1
          }
          return
        }
        if (sub === 'audit' && third) {
          const settings = loadCliSettings()
          if (!settings.accessToken) {
            console.error('Not signed in. Run: mb-browser login <username>')
            process.exitCode = 1
            return
          }
          const { api } = createCliRuntime(settings)
          const limit = Number.parseInt(flagValue(argv, 'limit') ?? '50', 10)
          try {
            const entries = await api.listBrowserAccessAudit(
              third,
              Number.isFinite(limit) ? limit : 50,
            )
            console.log(JSON.stringify(entries, null, 2))
          }
          catch (err) {
            console.error(err instanceof Error ? err.message : String(err))
            process.exitCode = 1
          }
          return
        }
        if (sub === 'shares' && third) {
          const settings = loadCliSettings()
          if (!settings.accessToken) {
            console.error('Not signed in. Run: mb-browser login <username>')
            process.exitCode = 1
            return
          }
          const { api } = createCliRuntime(settings)
          try {
            const shares = await api.listBrowserShares(third)
            console.log(JSON.stringify(shares, null, 2))
          }
          catch (err) {
            console.error(err instanceof Error ? err.message : String(err))
            process.exitCode = 1
          }
          return
        }
        if (sub === 'unshare' && third) {
          const userId = positional[3]
          if (!userId) {
            console.error('Usage: mb-browser browsers unshare <browserId> <userId>')
            process.exitCode = 1
            return
          }
          const settings = loadCliSettings()
          if (!settings.accessToken) {
            console.error('Not signed in. Run: mb-browser login <username>')
            process.exitCode = 1
            return
          }
          const { api } = createCliRuntime(settings)
          try {
            const result = await api.unshareBrowser(third, userId)
            console.log(JSON.stringify(result, null, 2))
          }
          catch (err) {
            console.error(err instanceof Error ? err.message : String(err))
            process.exitCode = 1
          }
          return
        }
        if (sub === 'message' && third) {
          const kind = flagValue(argv, 'kind') ?? 'other'
          const body = flagValue(argv, 'body')
          if (!body) {
            console.error('Usage: mb-browser browsers message <browserId> --kind delete|edit|assign|other --body <text>')
            process.exitCode = 1
            return
          }
          const settings = loadCliSettings()
          if (!settings.accessToken) {
            console.error('Not signed in. Run: mb-browser login <username>')
            process.exitCode = 1
            return
          }
          const { api } = createCliRuntime(settings)
          try {
            const result = await api.messageAdmin(third, {
              kind: kind as import('@mb-browser/shared').AdminMessageKind,
              body,
            })
            console.log(JSON.stringify(result, null, 2))
          }
          catch (err) {
            console.error(err instanceof Error ? err.message : String(err))
            process.exitCode = 1
          }
          return
        }
        if (sub === 'batch') {
          const action = third
          const ids = splitIdList(flagValue(argv, 'ids'))
          if (!action || ids.length === 0) {
            console.error('Usage: mb-browser browsers batch <tag|group|delete|clone> ... --ids <id1,id2>')
            process.exitCode = 1
            return
          }

          const settings = loadCliSettings()
          if (!settings.accessToken) {
            console.error('Not signed in. Run: mb-browser login <username>')
            process.exitCode = 1
            return
          }

          const { api } = createCliRuntime(settings)
          let result: Awaited<ReturnType<typeof api.batchBrowsers>>

          try {
            if (action === 'tag') {
              const op = positional[3]
              const tagId = positional[4]
              if ((op !== 'add' && op !== 'remove') || !tagId)
                throw new Error('Usage: mb-browser browsers batch tag <add|remove> <tagId> --ids <id1,id2>')
              result = await api.batchBrowsers({
                ids,
                action: op === 'add' ? 'tag_add' : 'tag_remove',
                payload: { tagIds: [tagId] },
              })
            }
            else if (action === 'group') {
              const op = positional[3]
              const groupId = positional[4]
              if (op !== 'set' || !groupId)
                throw new Error('Usage: mb-browser browsers batch group set <groupId|none> --ids <id1,id2>')
              result = await api.batchBrowsers({
                ids,
                action: 'group_set',
                payload: { groupId: groupId === 'none' ? null : groupId },
              })
            }
            else if (action === 'delete') {
              result = await api.batchAdminBrowsers({ ids, action: 'delete' })
            }
            else if (action === 'clone') {
              const prefix = flagValue(argv, 'prefix')?.trim()
              result = await api.batchAdminBrowsers({
                ids,
                action: 'clone',
                payload: prefix ? { namePrefix: prefix } : undefined,
              })
            }
            else {
              throw new Error(`Unknown batch action: ${action}`)
            }
          }
          catch (err) {
            console.error(err instanceof Error ? err.message : String(err))
            process.exitCode = 1
            return
          }

          console.log(JSON.stringify(result, null, 2))
          if (result.failed > 0)
            process.exitCode = 1
          return
        }
        if (sub === 'list') {
          const settings = loadCliSettings()
          if (!settings.accessToken) {
            console.error('Not signed in. Run: mb-browser login <username>')
            process.exitCode = 1
            return
          }
          const { api } = createCliRuntime(settings)
          const scope = flagValue(argv, 'scope') as import('@mb-browser/shared').BrowserListScope | undefined
          const browsers = await api.listBrowsers(scope ? { scope } : undefined)
          console.log(JSON.stringify(browsers, null, 2))
          return
        }
        if (sub === 'create' && third) {
          const settings = loadCliSettings()
          if (!settings.accessToken) {
            console.error('Not signed in. Run: mb-browser login <username>')
            process.exitCode = 1
            return
          }
          const { api } = createCliRuntime(settings)
          const browser = await api.createBrowser({ name: third })
          console.log(JSON.stringify(browser, null, 2))
          return
        }
        if (sub === 'config' && third) {
          const browserId = third
          const action = positional[3]
          if (action === 'get') {
            await runBrowserConfigGet(browserId)
            return
          }
          if (action === 'set') {
            await runBrowserConfigSet(browserId, argv)
            return
          }
          if (action === 'audit') {
            await runBrowserConfigAudit(browserId, argv)
            return
          }
          printBrowserConfigHelp()
          process.exitCode = 1
          return
        }
        if (sub === 'metadata' && third) {
          const browserId = third
          const action = positional[3]
          if (action === 'get') {
            await runBrowserMetadataGet(browserId)
            return
          }
          if (action === 'set') {
            await runBrowserMetadataSet(browserId, argv)
            return
          }
          if (action === 'audit') {
            await runBrowserMetadataAudit(browserId, argv)
            return
          }
          printBrowserMetadataHelp()
          process.exitCode = 1
          return
        }
        break
      case 'browser-tags':
        if (sub === 'list') {
          await runBrowserTagsList()
          return
        }
        printBrowserTagsHelp()
        process.exitCode = 1
        return
      case 'api':
        if (sub === 'test') {
          const settings = loadCliSettings()
          if (!settings.accessToken) {
            console.error('Not signed in. Run: mb-browser login <username>')
            process.exitCode = 1
            return
          }
          const { api } = createCliRuntime(settings)
          const browsers = await api.listBrowsers()
          console.log(JSON.stringify({ ok: true, browserCount: browsers.length }, null, 2))
          return
        }
        break
    }

    console.error(`Unknown command: ${positional.join(' ')}`)
    printHelp()
    process.exitCode = 1
  }
  catch (err) {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  }
}

void main()
