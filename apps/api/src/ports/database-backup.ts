/**
 * ADR-025：数据库备份端口。各入口按自己的数据库选实现：
 * - 通用（任何 D1 形状的库，Cloudflare 入口默认）：白名单表逐页导出 JSON → `backups/d1/`；
 * - 自建 SQLite：`VACUUM INTO` 整库快照 → `backups/sqlite/`（apps/server/src/sqlite-backup.ts）。
 *
 * 实现方负责把备份写进对象存储并按保留期清理；「最近一次备份」状态由调用方
 * （lib/database-backup.ts）统一记录，健康检查与指标只看那里。
 */
export interface DatabaseBackupResult {
  ok: boolean
  /** 本次备份在对象存储里的前缀（以 `/` 结尾）。 */
  prefix: string
  /** 备份包含的表。 */
  tables: string[]
  rowCounts: Record<string, number>
  error?: string
}

export interface DatabaseBackup {
  /** 备份由数据库自身的工具负责（如 PostgreSQL 的 pg_dump / 托管快照）：健康检查不再要求本服务的备份记录。 */
  readonly managedExternally?: boolean
  /** 生成一份备份。失败时返回 ok:false（并尽力清掉不完整的对象），不抛错。 */
  run: (now: Date) => Promise<DatabaseBackupResult>
  /** 删除超过保留期的备份；只认自己写出的前缀格式，不碰手工放入的对象。 */
  prune: (nowMs: number) => Promise<{ deleted: number }>
}
