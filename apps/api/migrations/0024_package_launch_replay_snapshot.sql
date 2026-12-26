-- activate 按 nonce 重放时
-- 1) 用签发当时的次数上限 / 许可到期时间重建令牌（管理员之后改了许可，重放的令牌仍与原令牌一致）；
-- 2) replayed_at 标记已重放的记录，退次（refundLaunch）跳过它——令牌已经交付，不能再退。
ALTER TABLE package_license_launches ADD COLUMN max_launches_at_issue INTEGER NULL;
ALTER TABLE package_license_launches ADD COLUMN license_expires_at_at_issue TEXT NULL;
ALTER TABLE package_license_launches ADD COLUMN replayed_at TEXT NULL;
