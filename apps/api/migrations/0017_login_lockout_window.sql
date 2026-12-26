-- 登录失败计数带时间窗，计数与锁定在单条 UPSERT 里原子完成。
-- window_started_at 为本轮计数的起点（毫秒时间戳）。旧行为 NULL：未锁定的按「窗口已过」处理，
-- 下一次失败从 1 重新计数；仍在锁定期内的保持锁定直到 locked_until 过期。
ALTER TABLE login_lockouts ADD COLUMN window_started_at INTEGER;
