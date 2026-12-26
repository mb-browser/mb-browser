-- 0005: 归属操作日志可读、可追溯、跨 Browser 删除保留（ADR-018）
-- 1) browser_access_audit 增加用户名/浏览器名快照与 details；browser_id 改为 ON DELETE SET NULL
-- 2) admin_messages 记录已读时间与操作人

CREATE TABLE browser_access_audit_new (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NULL REFERENCES browsers(id) ON DELETE SET NULL,
  browser_name TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor_username TEXT NOT NULL DEFAULT '',
  from_user_id TEXT NULL,
  from_username TEXT NULL,
  to_user_id TEXT NULL,
  to_username TEXT NULL,
  details_json TEXT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO browser_access_audit_new (
  id, browser_id, browser_name, action, actor_user_id, actor_username,
  from_user_id, from_username, to_user_id, to_username, details_json, created_at
)
SELECT
  old.id,
  old.browser_id,
  COALESCE((SELECT b.name FROM browsers b WHERE b.id = old.browser_id), ''),
  old.action,
  old.actor_user_id,
  COALESCE((SELECT u.username FROM users u WHERE u.id = old.actor_user_id), ''),
  old.from_user_id,
  (SELECT u.username FROM users u WHERE u.id = old.from_user_id),
  old.to_user_id,
  (SELECT u.username FROM users u WHERE u.id = old.to_user_id),
  NULL,
  old.created_at
FROM browser_access_audit old;

DROP TABLE browser_access_audit;
ALTER TABLE browser_access_audit_new RENAME TO browser_access_audit;

CREATE INDEX IF NOT EXISTS idx_browser_access_audit_browser
  ON browser_access_audit(browser_id, created_at);
CREATE INDEX IF NOT EXISTS idx_browser_access_audit_created
  ON browser_access_audit(created_at);

ALTER TABLE admin_messages ADD COLUMN read_at TEXT NULL;
ALTER TABLE admin_messages ADD COLUMN read_by_user_id TEXT NULL;
