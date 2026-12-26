-- 管理员强制释放 / 强制接管的终态吊销记录。
-- 与删锁同一个 batch 写入，续期失败时按 (browser_id, instance_id) 判断「被吊销」还是「自然过期」，
-- 不再依赖异步写入的 sync_log。每日维护修剪 7 天前的记录。
CREATE TABLE IF NOT EXISTS sync_lock_revocations (
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL,
  action TEXT NOT NULL,
  revoked_at TEXT NOT NULL,
  PRIMARY KEY (browser_id, instance_id)
);

CREATE INDEX IF NOT EXISTS idx_sync_lock_revocations_revoked_at ON sync_lock_revocations(revoked_at);

-- 回退两步计数，许可恢复为签发即扣次。先删索引再删列。
DROP INDEX IF EXISTS idx_package_license_launches_pending;
ALTER TABLE package_license_launches DROP COLUMN status;

-- 回退日志外送，(created_at, id) 复合索引只服务于外送游标。
DROP INDEX IF EXISTS idx_app_logs_created_at_id;
