-- 0002: 接管握手
-- B 端请求接管正被 A 端使用的 Browser；A 端同意后自行优雅关闭上传，B 端自动拉起。
CREATE TABLE IF NOT EXISTS takeover_requests (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  from_instance_id TEXT NOT NULL,
  to_instance_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_takeover_requests_browser_status
  ON takeover_requests(browser_id, status);
