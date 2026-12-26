-- 0007: sync_log 快照化，接入全局操作日志并跨 Browser 删除保留（ADR-018 审计完整性）
-- browser_id 改为 ON DELETE SET NULL；写入 browser_name 快照；其余列保持不变。

CREATE TABLE sync_log_new (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NULL REFERENCES browsers(id) ON DELETE SET NULL,
  browser_name TEXT NOT NULL DEFAULT '',
  instance_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO sync_log_new (id, browser_id, browser_name, instance_id, action, detail, created_at)
SELECT
  old.id,
  old.browser_id,
  COALESCE((SELECT b.name FROM browsers b WHERE b.id = old.browser_id), ''),
  old.instance_id,
  old.action,
  old.detail,
  old.created_at
FROM sync_log old;

DROP TABLE sync_log;
ALTER TABLE sync_log_new RENAME TO sync_log;

CREATE INDEX IF NOT EXISTS idx_sync_log_browser_id ON sync_log(browser_id);
CREATE INDEX IF NOT EXISTS idx_sync_log_created_at ON sync_log(created_at);
