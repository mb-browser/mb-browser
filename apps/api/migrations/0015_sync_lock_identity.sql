-- 同步锁与实例绑定用户身份；锁记录最后续期时间供 stale 判定。
-- 旧行这些列为 NULL，按「未绑定」兼容：下一次 acquire / renew / heartbeat 时补写。
ALTER TABLE sync_locks ADD COLUMN holder_user_id TEXT;
ALTER TABLE sync_locks ADD COLUMN renewed_at TEXT;
ALTER TABLE instances ADD COLUMN user_id TEXT;
