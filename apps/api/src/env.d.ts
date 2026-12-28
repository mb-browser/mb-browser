import type { DatabaseBackup } from './ports/database-backup.js'
import type { ObjectStore } from './ports/object-store.js'

/**
 * ADR-025：运行入口注入的端口。worker-configuration.d.ts 由 `wrangler types` 生成，
 * 这里通过声明合并补上入口装配的字段，重新生成类型不会覆盖。
 */
declare global {
  interface Env {
    /** 对象存储端口；Worker 入口包装 STORAGE，Node 入口注入本地目录适配器。 */
    STORAGE: ObjectStore
    /** 本次请求的对端 IP（见 lib/rate-limit.ts resolveClientIp）；计划任务里没有。 */
    CLIENT_IP?: string
    /** 数据库备份实现；未注入时用通用的表级 JSON 导出（lib/database-backup.ts）。 */
    DB_BACKUP?: DatabaseBackup
    /**
     * 运行入口：`node` = apps/server 自建，未设 = Cloudflare Worker。只用于健康检查判断
     * 「经服务端中转上传」是否算降级（Worker 的 CPU / 请求体限制下才算）。
     */
    RUNTIME?: 'node'
    /**
     * 对象存储是服务端本机目录（apps/server 本地适配器）。客户端无法直传到这里，
     * 所以 direct 上传模式不可用：存储目标拒绝保存为 direct，健康检查报错。
     */
    STORAGE_LOCAL?: true
  }
}

export {}
