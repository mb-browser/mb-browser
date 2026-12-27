#!/usr/bin/env node
// ADR-025：自建发行物 = 服务端单文件 + 两套迁移 + 同源托管的 Admin。
// 产物：apps/server/dist/{main.js, migrations/, migrations-pg/, admin/}，Docker 镜像与裸机部署共用。
import { spawnSync } from 'node:child_process'
import { cpSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'

function run(cmd, args) {
  console.log(`> ${cmd} ${args.join(' ')}`)
  const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' })
  if (r.status !== 0)
    process.exit(r.status ?? 1)
}

// server build 会先清空 dist/，所以 Admin 排在它后面拷入
run(pnpm, ['build:server'])
run(process.execPath, [join(root, 'scripts/build-admin.mjs')])
cpSync(join(root, 'apps/admin/dist-mounted/admin'), join(root, 'apps/server/dist/admin'), { recursive: true })
console.log('self-host bundle ready: apps/server/dist')
