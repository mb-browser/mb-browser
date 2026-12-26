import { createServer } from 'node:net'

/**
 * 为本机 Electron/CloakBrowser 分配空闲调试端口。
 *
 * 旧的 `19xxx + random` 在连续运行或旧浏览器未完全退出时会撞端口：
 * 应用拿不到调试端口，而测试可能连到残留进程，表现为 context 立即关闭。
 */
export function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => {
        if (port > 0)
          resolve(port)
        else
          reject(new Error('failed to allocate a free local port'))
      })
    })
  })
}
