/**
 * 主进程里带稳定错误码的错误。
 * renderer 按 code 映射本地化文案；message 仅作为技术详情/兜底。
 */
export class LocalizedIpcError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'LocalizedIpcError'
  }
}
