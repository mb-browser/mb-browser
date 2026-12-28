import { readFile, stat } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { ADMIN_SECURITY_HEADERS } from '@mb-browser/shared'

/**
 * ADR-025 §6：自建服务端同源托管构建好的 Admin（挂在 `/admin/`，API 根路径 `/` 不变）。
 * Admin 用 hash 路由，不需要把未知路径回退到 index.html；同源访问 `/api`、`/login`、`/refresh-token`，
 * 不需要 Pages Functions 那层转发。
 */
export const ADMIN_MOUNT = '/admin'

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
}

export type AdminStaticHandler = (request: Request) => Promise<Response | null>

/** 返回 null 表示不归 Admin 管（交给 API）。 */
export function createAdminStatic(dir: string): AdminStaticHandler {
  const root = resolve(dir)
  return async (request) => {
    const url = new URL(request.url)
    const path = url.pathname
    if (path !== ADMIN_MOUNT && !path.startsWith(`${ADMIN_MOUNT}/`))
      return null
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } })
    if (path === ADMIN_MOUNT)
      return new Response(null, { status: 308, headers: { Location: `${ADMIN_MOUNT}/${url.search}` } })

    let rel: string
    try {
      rel = decodeURIComponent(path.slice(ADMIN_MOUNT.length + 1))
    }
    catch {
      return new Response('Bad Request', { status: 400 })
    }
    if (rel === '' || rel.endsWith('/'))
      rel += 'index.html'
    // 解码后再判断越界：`..`、编码的分隔符、NUL 都不能跳出 Admin 目录
    const file = resolve(root, rel)
    if (rel.includes('\0') || (file !== root && !file.startsWith(root + sep)))
      return new Response('Not Found', { status: 404 })

    try {
      const info = await stat(file)
      if (!info.isFile())
        return new Response('Not Found', { status: 404 })
      // 只有 static/ 下的构建产物文件名带哈希，可长期缓存；入口页、platform-config.json、
      // logo / favicon 等文件名固定，每次都要验证，升级后才能拿到新内容
      const hashed = file.startsWith(join(root, 'static') + sep)
      const headers = new Headers({
        ...ADMIN_SECURITY_HEADERS,
        'Content-Type': CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
        'Content-Length': String(info.size),
        'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
      })
      const body = request.method === 'HEAD' ? null : await readFile(file)
      return new Response(body, { status: 200, headers })
    }
    catch {
      return new Response('Not Found', { status: 404 })
    }
  }
}
