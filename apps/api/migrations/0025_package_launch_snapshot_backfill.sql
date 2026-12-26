-- 0024 之前写入、带 request_nonce 的启动记录没有签发时快照；
-- 按许可当前值回填，避免重放时把 NULL 当成「不限次 / 不到期」签进令牌
UPDATE package_license_launches
SET max_launches_at_issue = (SELECT l.max_launches FROM package_licenses l WHERE l.id = package_license_launches.license_id),
    license_expires_at_at_issue = (SELECT l.expires_at FROM package_licenses l WHERE l.id = package_license_launches.license_id)
WHERE request_nonce IS NOT NULL
  AND max_launches_at_issue IS NULL
  AND license_expires_at_at_issue IS NULL;
