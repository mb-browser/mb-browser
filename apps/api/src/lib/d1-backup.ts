import { getAppSetting, setAppSetting } from './app-settings.js'

/** 表名白名单：仅允许常量中的表进入 SELECT，禁止拼接用户输入。 */
export const D1_BACKUP_TABLES = [
  'users',
  'user_preferences',
  'app_settings',
  'browsers',
  'browser_groups',
  'browser_tag_definitions',
  'browser_tag_assignments',
  'cloudflare_accounts',
  'geo_lookup_templates',
  'browser_snapshots',
  'browser_extensions',
  'proxy_profiles',
  // 代理档案分配；漏备份的话恢复后普通用户看不到任何档案
  'proxy_profile_grants',
  'browser_shares',
  'browser_access_audit',
  'browser_config_audit',
  'browser_metadata_audit',
  'sync_log',
  'admin_messages',
  'takeover_requests',
  // 导出包许可；漏备份会让已签发许可在恢复后全部失效
  'package_licenses',
  'package_license_activations',
  'package_license_launches',
  // ADR-023：第三方身份绑定；漏备份的话恢复后 GitHub 登录会建出重复的新账号
  'user_identities',
] as const

/**
 * 明确不备份的表与理由。迁移里新增表若两边都没登记，守卫测试会失败。
 */
export const D1_BACKUP_EXCLUDED: Readonly<Record<string, string>> = {
  sessions: '运行时会话；恢复后用户重新登录即可，备份会延长被盗 token 的寿命',
  refresh_tokens: '同 sessions，含可换取 access token 的摘要',
  rate_limit_buckets: '短期限流计数器',
  login_lockouts: '短期登录锁定状态',
  instances: '运行中实例心跳，恢复时必然过期',
  sync_locks: '运行时同步锁，恢复旧锁会误挡启动',
  sync_lock_revocations: '运行时锁吊销记录，只对当次运行的实例有意义',
  app_logs: '高频日志，按月归档到 R2（app-logs-archive），不进 D1 备份',
  oauth_flows: 'OAuth 短期状态（10 分钟 state / 60 秒登录码），恢复时必然过期',
}

/** 单页行数：避免单次 SELECT * 撞上 D1 结果大小 / 时长上限。 */
export const D1_BACKUP_PAGE_SIZE = 2000

/**
 * 恢复到空库时的插入顺序：被引用表先写入。
 * - proxy_profiles 必须先于 browsers（browsers.proxy_profile_id）；
 * - proxy_profile_grants 依赖 users + proxy_profiles；
 * - browser_extensions / browser_shares 依赖 users + browsers；
 * - 审计/同步/消息/接管请求依赖 browsers（browser_id 可为 NULL，但仍应后置）。
 */
export const D1_BACKUP_RESTORE_ORDER = [
  'users',
  'user_identities',
  'browser_groups',
  'browser_tag_definitions',
  'geo_lookup_templates',
  'proxy_profiles',
  'proxy_profile_grants',
  'app_settings',
  'user_preferences',
  'browsers',
  'browser_tag_assignments',
  'browser_extensions',
  'browser_shares',
  'browser_snapshots',
  'browser_access_audit',
  'browser_metadata_audit',
  'browser_config_audit',
  'sync_log',
  'admin_messages',
  'takeover_requests',
  'cloudflare_accounts',
  'package_licenses',
  'package_license_activations',
  'package_license_launches',
] as const

export const D1_BACKUP_RETAIN_MS = 30 * 24 * 60 * 60 * 1000

export const D1_BACKUP_LAST_AT_KEY = 'd1_backup_last_at'
export const D1_BACKUP_LAST_OK_KEY = 'd1_backup_last_ok'

const BACKUP_ROOT = 'backups/d1/'

export interface D1BackupResult {
  ok: boolean
  prefix: string
  tables: string[]
  rowCounts: Record<string, number>
  error?: string
}

/** ISO 中 `:` / `.` 对部分对象存储不友好，统一换成 `-`。 */
export function backupObjectPrefix(now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  return `${BACKUP_ROOT}${stamp}/`
}

/** 将 `backups/d1/{sanitized-iso}/` 解析回 epoch ms；无法解析则返回 null。 */
export function backupPrefixToMs(prefix: string): number | null {
  const match = prefix.match(/^backups\/d1\/(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3}Z)\/?$/)
  if (!match)
    return null
  const iso = `${match[1]}:${match[2]}:${match[3]}.${match[4]}`
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

/** 只有合法备份前缀才可能过期；未知目录/手工备份一律不删。 */
export function isExpiredBackupPrefix(
  prefix: string,
  nowMs: number,
  retainMs: number = D1_BACKUP_RETAIN_MS,
): boolean {
  const createdMs = backupPrefixToMs(prefix)
  if (createdMs == null)
    return false
  return nowMs - createdMs > retainMs
}

function uniqueBackupPrefixes(keys: string[]): string[] {
  const prefixes = new Set<string>()
  for (const key of keys) {
    if (!key.startsWith(BACKUP_ROOT))
      continue
    const rest = key.slice(BACKUP_ROOT.length)
    const slash = rest.indexOf('/')
    if (slash <= 0)
      continue
    prefixes.add(`${BACKUP_ROOT}${rest.slice(0, slash + 1)}`)
  }
  return [...prefixes]
}

async function listAllKeys(bucket: R2Bucket, prefix: string): Promise<string[]> {
  const keys: string[] = []
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 })
    for (const obj of page.objects)
      keys.push(obj.key)
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return keys
}

export async function pruneD1Backups(
  bucket: R2Bucket,
  nowMs: number,
  retainMs: number = D1_BACKUP_RETAIN_MS,
): Promise<{ deleted: number }> {
  const keys = await listAllKeys(bucket, BACKUP_ROOT)
  const expired = uniqueBackupPrefixes(keys).filter(p => isExpiredBackupPrefix(p, nowMs, retainMs))
  let deleted = 0
  for (const prefix of expired) {
    const under = keys.filter(k => k.startsWith(prefix))
    for (const key of under) {
      await bucket.delete(key)
      deleted++
    }
  }
  return { deleted }
}

/**
 * 按 rowid 键集分页导出（所有业务表都是普通 rowid 表）；每页一个分片对象。
 * 只有一页时文件名为 `<table>.json`；多页时为 `<table>.0001.json` …，旧工具只认 `<table>.json`
 * 会显式报缺失，而不是静默只恢复第一页。
 */
async function dumpTablePaged(
  env: { DB: D1Database, BROWSERS_BUCKET: R2Bucket },
  prefix: string,
  table: string,
): Promise<{ rowCount: number, shards: string[] }> {
  const shards: string[] = []
  let rowCount = 0
  let after = 0
  for (let page = 1; ; page++) {
    // 多取一行用来判断是否还有下一页，从而在写第一页时就能决定文件名；每页读到即写，内存只占一页
    const { results } = await env.DB
      .prepare(`SELECT rowid AS __mb_rowid, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`)
      .bind(after, D1_BACKUP_PAGE_SIZE + 1)
      .all<Record<string, unknown>>()
    const fetched = results ?? []
    const hasMore = fetched.length > D1_BACKUP_PAGE_SIZE
    const rows = hasMore ? fetched.slice(0, D1_BACKUP_PAGE_SIZE) : fetched
    const name = page === 1 && !hasMore ? `${table}.json` : `${table}.${String(page).padStart(4, '0')}.json`
    await env.BROWSERS_BUCKET.put(
      `${prefix}${name}`,
      JSON.stringify(rows.map(({ __mb_rowid: _rowid, ...row }) => row)),
      { httpMetadata: { contentType: 'application/json' } },
    )
    shards.push(name)
    rowCount += rows.length
    if (!hasMore)
      break
    after = Number(rows[rows.length - 1]!.__mb_rowid)
  }
  return { rowCount, shards }
}

export async function runD1Backup(
  env: {
    DB: D1Database
    BROWSERS_BUCKET: R2Bucket
  },
  now: Date = new Date(),
): Promise<D1BackupResult> {
  const prefix = backupObjectPrefix(now)
  const tables = [...D1_BACKUP_TABLES]
  const rowCounts: Record<string, number> = {}
  const shards: Record<string, string[]> = {}
  const createdAt = now.toISOString()

  try {
    for (const table of D1_BACKUP_TABLES) {
      // 表名仅来自白名单常量；users 保留 password_hash（恢复账号需要）与 permissions
      const result = await dumpTablePaged(env, prefix, table)
      rowCounts[table] = result.rowCount
      shards[table] = result.shards
    }

    const manifest = {
      // format 2：表数据按 shards 列出的文件拼接；单分片仍叫 `<table>.json`，与 format 1 兼容
      format: 2,
      createdAt,
      tables,
      restoreOrder: [...D1_BACKUP_RESTORE_ORDER],
      rowCounts,
      shards,
      ok: true,
    }
    await env.BROWSERS_BUCKET.put(
      `${prefix}manifest.json`,
      JSON.stringify(manifest),
      { httpMetadata: { contentType: 'application/json' } },
    )

    await setAppSetting(env.DB, D1_BACKUP_LAST_AT_KEY, createdAt)
    await setAppSetting(env.DB, D1_BACKUP_LAST_OK_KEY, '1')

    return { ok: true, prefix, tables, rowCounts }
  }
  catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    // 部分 put 后失败：尽量删掉不完整表文件，并留下 ok:false manifest（恢复须 ok:true）
    try {
      const keys = await listAllKeys(env.BROWSERS_BUCKET, prefix)
      for (const key of keys) {
        if (key === `${prefix}manifest.json`)
          continue
        await env.BROWSERS_BUCKET.delete(key)
      }
      await env.BROWSERS_BUCKET.put(
        `${prefix}manifest.json`,
        JSON.stringify({
          createdAt,
          tables,
          rowCounts,
          ok: false,
          error,
        }),
        { httpMetadata: { contentType: 'application/json' } },
      )
    }
    catch {
      // 清理/失败 manifest 尽力而为
    }
    try {
      await setAppSetting(env.DB, D1_BACKUP_LAST_OK_KEY, '0')
    }
    catch {
      // 写入失败标记失败时仍返回结果
    }
    return { ok: false, prefix, tables, rowCounts, error }
  }
}

export async function getD1BackupStatus(db: D1Database): Promise<{ lastAt: string | null, lastOk: boolean | null }> {
  const lastAt = await getAppSetting(db, D1_BACKUP_LAST_AT_KEY)
  const lastOkRaw = await getAppSetting(db, D1_BACKUP_LAST_OK_KEY)
  const lastOk = lastOkRaw == null ? null : lastOkRaw === '1'
  return { lastAt, lastOk }
}
