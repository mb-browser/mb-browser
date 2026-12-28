import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 账户标识不入库。
 * - 仓库只跟踪 `apps/api/wrangler.jsonc.example`（无 `account_id`，D1 `database_id` 为占位符）；
 * - 真正使用的 `apps/api/wrangler.jsonc` 被 git 忽略：安装时从 example 复制（本地开发可直接用），
 *   远端资源 ID 由 `pnpm cf:bootstrap` 写入；
 * - 账户 ID 只来自环境变量 `CLOUDFLARE_ACCOUNT_ID`。
 */
export const PLACEHOLDER_DATABASE_ID = '00000000-0000-0000-0000-000000000000'
export const LOCAL_CONFIG = 'wrangler.jsonc'
export const EXAMPLE_CONFIG = 'wrangler.jsonc.example'
/** 允许本地与 example 不同的字段（账户 / 资源标识）。 */
const IDENTIFIER_KEYS = new Set(['account_id'])
/**
 * vars 里按部署填写的值：example 不带（各家地址不同），本地有没有、填什么都不算漂移。
 * ADMIN_ORIGIN 只在启用 Admin 端 GitHub 登录时需要；是否误指向 Pages 由 staleAdminOrigin 单独检查。
 */
const DEPLOYMENT_VARS = new Set(['ADMIN_ORIGIN'])

/** 去掉 JSONC 的注释与尾随逗号；字符串内的 `//`、`/*` 原样保留。 */
export function stripJsonc(text: string): string {
  let out = ''
  let i = 0
  let inString = false
  while (i < text.length) {
    const ch = text[i]!
    const next = text[i + 1]
    if (inString) {
      out += ch
      if (ch === '\\') {
        out += next ?? ''
        i += 2
        continue
      }
      if (ch === '"')
        inString = false
      i++
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n')
        i++
      continue
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? text.length : end + 2
      continue
    }
    out += ch
    i++
  }
  // 尾随逗号（此时已无注释；字符串里出现 ",}" 的情况在配置中不存在）
  return out.replace(/,(\s*[}\]])/g, '$1')
}

export function parseJsonc(text: string): unknown {
  return JSON.parse(stripJsonc(text))
}

export interface ApiWranglerConfig {
  source: 'local' | 'example'
  path: string
  text: string
  config: Record<string, unknown>
}

/** 读取 API 的 wrangler 配置：优先被忽略的本地文件，否则用跟踪的 example。 */
export function readApiWranglerConfig(apiCwd: string): ApiWranglerConfig | null {
  for (const [source, name] of [['local', LOCAL_CONFIG], ['example', EXAMPLE_CONFIG]] as const) {
    const path = join(apiCwd, name)
    if (!existsSync(path))
      continue
    const text = readFileSync(path, 'utf8')
    return { source, path, text, config: parseJsonc(text) as Record<string, unknown> }
  }
  return null
}

function d1DatabaseId(config: Record<string, unknown>): string | null {
  const dbs = config.d1_databases
  if (!Array.isArray(dbs) || dbs.length === 0)
    return null
  const id = (dbs[0] as { database_id?: unknown }).database_id
  return typeof id === 'string' ? id : null
}

export type LocalDatabaseIdState =
  | { state: 'missing' }
  | { state: 'placeholder' }
  | { state: 'set', databaseId: string }

/** 本地 wrangler.jsonc 的 D1 database_id 状态（远端部署前必须为 set）。 */
export function readLocalDatabaseId(apiCwd: string): LocalDatabaseIdState {
  const path = join(apiCwd, LOCAL_CONFIG)
  if (!existsSync(path))
    return { state: 'missing' }
  const id = d1DatabaseId(parseJsonc(readFileSync(path, 'utf8')) as Record<string, unknown>)
  if (!id || id === PLACEHOLDER_DATABASE_ID)
    return { state: 'placeholder' }
  return { state: 'set', databaseId: id }
}

/** 把配置文本里的占位 database_id 换成真实 ID（保留注释与格式）。 */
export function applyDatabaseId(text: string, databaseId: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(databaseId))
    throw new Error(`invalid D1 database id: ${databaseId}`)
  const needle = `"database_id": "${PLACEHOLDER_DATABASE_ID}"`
  if (!text.includes(needle))
    throw new Error('wrangler config has no placeholder database_id to replace')
  return text.replace(needle, `"database_id": "${databaseId}"`)
}

function withoutIdentifiers(config: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(config)) {
    if (IDENTIFIER_KEYS.has(key))
      continue
    if (key === 'vars' && value && typeof value === 'object') {
      copy[key] = Object.fromEntries(Object.entries(value).filter(([name]) => !DEPLOYMENT_VARS.has(name)))
      continue
    }
    if (key === 'd1_databases' && Array.isArray(value)) {
      copy[key] = value.map((db) => {
        const { database_id: _omit, ...rest } = db as Record<string, unknown>
        return rest
      })
      continue
    }
    copy[key] = value
  }
  return copy
}

/**
 * 本地配置与 example 的差异（顶层键名），忽略账户 / 资源标识。
 * 用于 deploy-check：example 更新后（新 cron、绑定等）本地被忽略的文件不会自动跟上。
 */
export function diffAgainstExample(local: unknown, example: unknown): string[] {
  const a = withoutIdentifiers(local as Record<string, unknown>)
  const b = withoutIdentifiers(example as Record<string, unknown>)
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
  return keys.filter(key => JSON.stringify(a[key]) !== JSON.stringify(b[key]))
}

export type WriteDatabaseIdResult =
  | { status: 'created' | 'updated' | 'unchanged' }
  | { status: 'conflict', existing: string }

/**
 * 把 D1 database_id 写入被忽略的本地 wrangler.jsonc（`cf:bootstrap` 使用）：
 * 缺失 → 从 example 生成；占位 → 填入；已是同一 ID → 不动；不同的真实 ID → 不覆盖，报告冲突。
 */
export function writeLocalDatabaseId(apiCwd: string, databaseId: string): WriteDatabaseIdResult {
  const localPath = join(apiCwd, LOCAL_CONFIG)
  const current = readLocalDatabaseId(apiCwd)
  if (current.state === 'set')
    return current.databaseId === databaseId ? { status: 'unchanged' } : { status: 'conflict', existing: current.databaseId }
  const base = current.state === 'missing'
    ? readFileSync(join(apiCwd, EXAMPLE_CONFIG), 'utf8')
    : readFileSync(localPath, 'utf8')
  writeFileSync(localPath, applyDatabaseId(base, databaseId), 'utf8')
  return { status: current.state === 'missing' ? 'created' : 'updated' }
}

/** 从 `wrangler d1 list --json` 输出中取指定库的 uuid。 */
export function parseD1DatabaseId(stdout: string, name: string): string | null {
  const start = stdout.indexOf('[')
  const end = stdout.lastIndexOf(']')
  if (start < 0 || end < start)
    return null
  const list = JSON.parse(stdout.slice(start, end + 1)) as Array<{ uuid?: unknown, name?: unknown }>
  const hit = list.find(db => db?.name === name)
  return typeof hit?.uuid === 'string' ? hit.uuid : null
}

/**
 * Admin 改由 Worker 同源托管（ADR-025）后，ADMIN_ORIGIN 仍指向 Cloudflare Pages 是升级遗留：
 * 删掉 Pages 项目后那个名字可能被别人注册，Admin 的 OAuth 登录码会被送到别人的站点。
 */
export function staleAdminOrigin(config: Record<string, unknown>): string | null {
  const vars = config.vars as Record<string, unknown> | undefined
  const origin = typeof vars?.ADMIN_ORIGIN === 'string' ? vars.ADMIN_ORIGIN : ''
  if (!origin)
    return null
  try {
    return new URL(origin).hostname.endsWith('.pages.dev') ? origin : null
  }
  catch {
    return null
  }
}
