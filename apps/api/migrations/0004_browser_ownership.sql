-- 0004: Browser 归属、使用级分享与归属审计（ADR-018）
-- 存量行 owner_user_id 为 NULL → 共享池；升级后可继续使用，但管理操作收紧为 Admin。
ALTER TABLE browsers ADD COLUMN owner_user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_browsers_owner_user_id ON browsers(owner_user_id);

-- 分享：owner 授权其他用户「使用」，不含管理权。
CREATE TABLE IF NOT EXISTS browser_shares (
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  granted_by_user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (browser_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_browser_shares_user_id ON browser_shares(user_id);

-- 归属/分享审计；用户删除后保留历史记录，因此 from/to/actor 不设 FK。
CREATE TABLE IF NOT EXISTS browser_access_audit (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  from_user_id TEXT NULL,
  to_user_id TEXT NULL,
  actor_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_browser_access_audit_browser
  ON browser_access_audit(browser_id, created_at);

-- 用户 → Admin 的留言收件箱（ADR-018 §6）。
CREATE TABLE IF NOT EXISTS admin_messages (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NULL REFERENCES browsers(id) ON DELETE SET NULL,
  browser_name TEXT NOT NULL,
  from_user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL,
  from_username TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'other',
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT,
  resolved_by_user_id TEXT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_messages_status
  ON admin_messages(status, created_at);
