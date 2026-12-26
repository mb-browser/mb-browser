-- refresh token 轮换改为「标记已轮换」而非直接删除，用于区分客户端并发与重放。
-- rotated_at 非空 = 已被消费；宽限期内再次出现视为客户端并发（只拒绝），之后再出现视为重放（撤销会话）。
-- 旧行 rotated_at 为 NULL，语义与之前「未消费」一致。
ALTER TABLE refresh_tokens ADD COLUMN rotated_at TEXT;
