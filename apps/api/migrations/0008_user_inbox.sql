-- 0008: 用户收件箱（ADR-018 §6 扩展）
-- Admin 可回复用户留言；用户端可查看线程与未读回复。
ALTER TABLE admin_messages ADD COLUMN reply_body TEXT NULL;
ALTER TABLE admin_messages ADD COLUMN replied_at TEXT NULL;
ALTER TABLE admin_messages ADD COLUMN replied_by_user_id TEXT NULL;
ALTER TABLE admin_messages ADD COLUMN user_read_at TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_admin_messages_from_user
  ON admin_messages(from_user_id, created_at DESC);
