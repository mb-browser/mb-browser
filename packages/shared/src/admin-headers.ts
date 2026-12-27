/**
 * Admin 静态页的安全响应头（自建服务端 `/admin/` 与 Worker 静态资源共用这一份）。
 * 各指令的依据见 docs/security.md「Admin 站点响应头」。Admin 与 API 同源，connect-src 只需 'self'
 * 加 Iconify 图标主机（菜单图标运行时在线加载）。
 */
export const ADMIN_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    "connect-src 'self' https://api.iconify.design https://api.simplesvg.com https://api.unisvg.com",
    "worker-src 'self' blob:",
    "frame-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
})
