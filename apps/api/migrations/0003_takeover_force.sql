-- 0003: 强制接管审计字段
-- 记录请求是否由 force 完成以及原因，便于 Admin 追踪滥用。
ALTER TABLE takeover_requests ADD COLUMN forced INTEGER NOT NULL DEFAULT 0;
ALTER TABLE takeover_requests ADD COLUMN force_reason TEXT;
