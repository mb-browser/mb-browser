import { BrowserWindow } from 'electron'
import { showMessageBoxWithTimeout } from './async-dialog.js'
import { formatBackupReason, tMain } from './locale.js'
import { getMainWindow } from './window-manager.js'

export async function promptFullBackup(reason: string): Promise<'full' | 'delta'> {
  const parent = getMainWindow() ?? BrowserWindow.getFocusedWindow() ?? undefined
  const detail = [
    tMain('backup.detailIntro'),
    tMain('backup.detailRecommend'),
    '',
    tMain('backup.trigger', { reason: formatBackupReason(reason) }),
    '',
    tMain('backup.postponeHint'),
  ].join('\n')

  const dialogOptions = {
    type: 'question' as const,
    buttons: [tMain('backup.fullNow'), tMain('backup.later')],
    defaultId: 0,
    cancelId: 1,
    title: tMain('backup.title'),
    message: tMain('backup.message'),
    detail,
  }

  // 异步 + 2 分钟无响应按「稍后」处理（Stop 同步路径上不能阻塞主进程）
  const { response } = await showMessageBoxWithTimeout(parent, dialogOptions)
  return response === 0 ? 'full' : 'delta'
}
