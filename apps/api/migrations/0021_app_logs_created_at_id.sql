-- 日志外送游标按 (created_at, id) 增量读取，补复合索引避免每次全表扫 app_logs。
CREATE INDEX IF NOT EXISTS idx_app_logs_created_at_id ON app_logs(created_at, id);