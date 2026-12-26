import { ref } from 'vue'
import { defineStore } from 'pinia'
import type { UserInboxMessage } from '@mb-browser/shared'

export const useInboxStore = defineStore('inbox', () => {
  const messages = ref<UserInboxMessage[]>([])
  const unreadCount = ref(0)
  const loading = ref(false)

  async function refreshUnread(): Promise<void> {
    if (!window.mbBrowser?.getMyInboxUnreadCount)
      return
    try {
      unreadCount.value = await window.mbBrowser.getMyInboxUnreadCount()
    }
    catch {
      // 轮询失败静默；登录失效由全局 auth 流程处理
    }
  }

  async function load(): Promise<void> {
    if (!window.mbBrowser?.getMyInbox)
      return
    loading.value = true
    try {
      messages.value = await window.mbBrowser.getMyInbox(100)
    }
    finally {
      loading.value = false
    }
  }

  /** 打开收件箱后清除未读徽标；保留当前列表的未读高亮，下次打开重新加载。 */
  async function markRead(): Promise<void> {
    if (!window.mbBrowser?.markMyInboxRead)
      return
    try {
      await window.mbBrowser.markMyInboxRead()
      unreadCount.value = 0
    }
    catch {
      // 标记失败不回滚 UI；下次轮询会恢复真实未读数
    }
  }

  function setUnreadCount(count: number): void {
    unreadCount.value = count
  }

  return {
    messages,
    unreadCount,
    loading,
    refreshUnread,
    setUnreadCount,
    load,
    markRead,
  }
})
