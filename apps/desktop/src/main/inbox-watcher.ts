import { BrowserWindow } from 'electron'
import type { UserInboxMessage } from '@mb-browser/shared'
import { runtimeHolder } from './runtime-holder.js'
import { tMain } from './locale.js'
import { showSystemNotification } from './system-notifications.js'
import { noteClientUpgradeRequired } from './update-check.js'
import { focusMainWindowAndSend } from './window-manager.js'

const POLL_INTERVAL_MS = 30_000
const MAX_TRACKED_REPLIES = 500

let timer: ReturnType<typeof setInterval> | null = null
/**
 * 每次 start / stop 递增。在途的轮询属于旧的一代，返回后不能再广播未读数或改状态
 * （否则登出后界面还会收到上一用户的未读数，换账号登录时被当成新用户的基线）。
 */
let generation = 0
/** 正在轮询的那一代；旧一代的在途请求不挡新一代的首次轮询。 */
let pollingGeneration: number | null = null
let initialized = false
let lastUnreadCount = 0
const seenReplies = new Set<string>()

function replyKey(message: UserInboxMessage): string {
  return `${message.id}:${message.repliedAt ?? ''}`
}

function broadcastUnread(count: number): void {
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed() && !win.webContents.isDestroyed())
        win.webContents.send('inbox:unread', count)
    }
    catch {
      // webContents 可能在检查与发送之间被销毁
    }
  }
}

function notifyNewReplies(replies: UserInboxMessage[]): void {
  if (replies.length === 0)
    return
  const count = replies.length
  const browserName = replies[0]?.browserName ?? ''
  showSystemNotification({
    title: tMain('inbox.notificationTitle'),
    body: count === 1
      ? tMain('inbox.notificationBodyOne', { name: browserName })
      : tMain('inbox.notificationBody', { count: String(count) }),
    onClick: () => focusMainWindowAndSend('inbox:open'),
  })
}

async function pollInbox(): Promise<void> {
  const mine = generation
  if (pollingGeneration === mine)
    return
  pollingGeneration = mine
  try {
    const { api } = runtimeHolder.get()
    const [count, inbox] = await Promise.all([
      api.getMyInboxUnreadCount(),
      api.getMyInbox(100),
    ])
    if (mine !== generation)
      return
    const unread = inbox.filter(message => message.unread)
    broadcastUnread(count)

    if (!initialized) {
      initialized = true
      lastUnreadCount = count
      for (const message of unread)
        seenReplies.add(replyKey(message))
      // 启动时已有未读回复：提示一次摘要，不重复逐条弹。
      notifyNewReplies(unread)
      return
    }

    if (count > lastUnreadCount) {
      const fresh = unread.filter(message => !seenReplies.has(replyKey(message)))
      notifyNewReplies(fresh.length > 0 ? fresh : unread.slice(0, 1))
    }
    lastUnreadCount = count

    for (const message of unread) {
      seenReplies.add(replyKey(message))
      if (seenReplies.size > MAX_TRACKED_REPLIES)
        seenReplies.clear()
    }
  }
  catch (err) {
    // 离线 / 登录失效时保持静默；下次轮询或重新登录后恢复。服务端要求升级时照常全局提示
    noteClientUpgradeRequired(err)
  }
  finally {
    if (pollingGeneration === mine)
      pollingGeneration = null
  }
}

/** 登录后启动；轮询未读回复并弹系统通知。不引入 WebSocket。 */
export function startInboxWatcher(): void {
  if (process.env.MB_BROWSER_E2E === '1')
    return
  if (timer)
    return
  generation += 1
  initialized = false
  lastUnreadCount = 0
  seenReplies.clear()
  void pollInbox()
  timer = setInterval(() => void pollInbox(), POLL_INTERVAL_MS)
}

export function stopInboxWatcher(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
  generation += 1
  initialized = false
  lastUnreadCount = 0
  seenReplies.clear()
  broadcastUnread(0)
}
