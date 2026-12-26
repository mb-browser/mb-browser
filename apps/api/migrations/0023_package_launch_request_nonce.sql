-- 导出包 activate 的幂等重试。客户端每次启动请求生成随机 nonce；
-- 同一许可下同一 nonce 只扣一次次数，重复请求按原启动记录重新签发同一张令牌。
-- 历史行为 NULL，不参与唯一约束。
ALTER TABLE package_license_launches ADD COLUMN request_nonce TEXT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_package_license_launches_request_nonce
  ON package_license_launches(license_id, request_nonce)
  WHERE request_nonce IS NOT NULL;
