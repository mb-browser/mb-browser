-- 两步计数协议。
-- activate 只登记一条 pending 启动，客户端确认浏览器拉起后调 confirm 才真正扣次。
-- 旧客户端（不带 supportsConfirm）仍按签发计数，写入的行直接是 confirmed。

ALTER TABLE package_license_launches
  ADD COLUMN status TEXT NOT NULL DEFAULT 'confirmed';

-- 惰性结算与「同一许可同时挂几条待确认」都要按 license + status + issued_at 过滤
CREATE INDEX IF NOT EXISTS idx_package_license_launches_pending
  ON package_license_launches(license_id, status, issued_at);
