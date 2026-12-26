-- 热库日志归档后不再整月删除，改为标记已归档；修剪按「已归档且超过 45 天」。
-- NULL = 尚未写入 R2 归档。迁移时仍在表里的行都未归档（此前归档成功即删除），保持 NULL 即可。
ALTER TABLE app_logs ADD COLUMN archived_at TEXT;

-- 每日 Cron 找「最早的未归档行」与按月取未归档行都走它；已归档的行不进索引
CREATE INDEX IF NOT EXISTS idx_app_logs_unarchived_ts ON app_logs(ts) WHERE archived_at IS NULL;
