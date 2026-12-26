-- 日志 v2：独立检索列 + err_json（ADR-019）
-- 只追加；旧行新列为 NULL，Admin/归档按可选字段处理。

ALTER TABLE app_logs ADD COLUMN event TEXT;
ALTER TABLE app_logs ADD COLUMN trace_id TEXT;
ALTER TABLE app_logs ADD COLUMN user_id TEXT;
ALTER TABLE app_logs ADD COLUMN instance_id TEXT;
ALTER TABLE app_logs ADD COLUMN route TEXT;
ALTER TABLE app_logs ADD COLUMN status INTEGER;
ALTER TABLE app_logs ADD COLUMN duration_ms INTEGER;
ALTER TABLE app_logs ADD COLUMN err_json TEXT;

CREATE INDEX IF NOT EXISTS idx_app_logs_event ON app_logs(event);
CREATE INDEX IF NOT EXISTS idx_app_logs_trace_id ON app_logs(trace_id);
CREATE INDEX IF NOT EXISTS idx_app_logs_user_id ON app_logs(user_id);
