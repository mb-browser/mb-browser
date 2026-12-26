import { nextTick, onBeforeUnmount, watch, type Ref } from 'vue'

const FOCUSABLE = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

/**
 * 弹窗最小无障碍：打开时聚焦首个可交互元素，Tab 不逃出，Escape 关闭，关闭后恢复焦点。
 * 只处理 DOM 行为；是否显示仍由调用方 v-model 控制。
 */
export function useDialogA11y(
  visible: Ref<boolean>,
  root: Ref<HTMLElement | null>,
  close: () => void,
  /**
   * 可选：显式指定关闭后焦点归还的目标。
   * 从下拉菜单 / 悬浮层里打开的浮层（菜单项本身会随菜单关闭而隐藏）需要它，
   * 否则焦点会被恢复到已隐藏的菜单项上，最终落到 body。
   */
  restoreFocusTo?: () => HTMLElement | null,
): void {
  let previouslyFocused: HTMLElement | null = null
  /** 只有真正打开过，关闭时才恢复焦点（否则组件挂载即隐藏时 restoreFocusTo 会误抢焦点） */
  let wasOpen = false

  function focusable(): HTMLElement[] {
    if (!root.value)
      return []
    return [...root.value.querySelectorAll<HTMLElement>(FOCUSABLE)]
      .filter(el => el.offsetParent !== null || el === document.activeElement)
  }

  function onKeydown(event: KeyboardEvent): void {
    if (!visible.value)
      return
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
      return
    }
    if (event.key !== 'Tab')
      return
    const items = focusable()
    if (items.length === 0)
      return
    const first = items[0]!
    const last = items[items.length - 1]!
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    }
    else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  watch(visible, async (open) => {
    if (open) {
      wasOpen = true
      previouslyFocused = document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
      await nextTick()
      // 表单类弹窗希望聚焦首个输入框而不是右上角关闭键，用 data-autofocus 显式指定
      const preferred = root.value?.querySelector<HTMLElement>('[data-autofocus]')
      const target = preferred && preferred.offsetParent !== null ? preferred : focusable()[0]
      target?.focus()
      document.addEventListener('keydown', onKeydown)
    }
    else {
      document.removeEventListener('keydown', onKeydown)
      if (wasOpen) {
        const target = restoreFocusTo?.() || previouslyFocused
        target?.focus()
      }
      previouslyFocused = null
      wasOpen = false
    }
  }, { immediate: true })

  onBeforeUnmount(() => {
    document.removeEventListener('keydown', onKeydown)
  })
}