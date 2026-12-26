// @vitest-environment happy-dom
import type { App, Ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import { useDialogA11y } from './useDialogA11y'

/** happy-dom 没有布局引擎：把 offsetParent 模拟成「挂到文档里就算可见」 */
let originalOffsetParent: PropertyDescriptor | undefined

beforeEach(() => {
  originalOffsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get(this: HTMLElement) {
      return this.isConnected ? document.body : null
    },
  })
})

afterEach(() => {
  if (originalOffsetParent)
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', originalOffsetParent)
  else
    delete (HTMLElement.prototype as { offsetParent?: unknown }).offsetParent
  document.body.innerHTML = ''
})

interface Harness {
  visible: Ref<boolean>
  closed: ReturnType<typeof vi.fn>
  app: App
}

function mountHarness(options: { restoreFocusTo?: () => HTMLElement | null, autofocus?: boolean } = {}): Harness {
  const withAutofocus = options.autofocus !== false
  const visible = ref(false)
  const closed = vi.fn()
  const root = ref<HTMLElement | null>(null)
  function close() {
    closed()
    visible.value = false
  }
  const HarnessComponent = defineComponent({
    setup() {
      useDialogA11y(visible, root, close, options.restoreFocusTo)
      return () => {
        if (!visible.value)
          return null
        return h('div', { ref: root, 'data-testid': 'dlg' }, [
          h('button', { id: 'dlg-close', type: 'button' }, 'close'),
          h('input', withAutofocus ? { id: 'dlg-name', 'data-autofocus': '' } : { id: 'dlg-name' }),
          h('button', { id: 'dlg-save', type: 'button' }, 'save'),
        ])
      }
    },
  })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(HarnessComponent)
  app.mount(host)
  return { visible, closed, app }
}

async function flush(): Promise<void> {
  await nextTick()
  await nextTick()
  await Promise.resolve()
}

function press(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const target = document.activeElement instanceof HTMLElement ? document.activeElement : document
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}

describe('useDialogA11y', () => {
  it('挂载即隐藏时不抢焦点，也不会在从未打开时调用 restoreFocusTo', async () => {
    const restoreTarget = document.createElement('button')
    document.body.appendChild(restoreTarget)
    const restoreFocusTo = vi.fn(() => restoreTarget)
    const outer = document.createElement('button')
    document.body.appendChild(outer)
    outer.focus()

    mountHarness({ restoreFocusTo })
    await flush()

    expect(document.activeElement).toBe(outer)
    expect(restoreFocusTo).not.toHaveBeenCalled()
  })

  it('打开时优先聚焦 [data-autofocus]，没有时聚焦首个可聚焦元素', async () => {
    const outer = document.createElement('button')
    document.body.appendChild(outer)
    outer.focus()
    const { visible } = mountHarness()

    visible.value = true
    await flush()
    expect(document.activeElement?.id).toBe('dlg-name')
  })

  it('没有 [data-autofocus] 时聚焦弹窗内首个可聚焦元素', async () => {
    const { visible } = mountHarness({ autofocus: false })
    visible.value = true
    await flush()
    expect(document.activeElement?.id).toBe('dlg-close')
  })

  it('Tab 在末尾回卷到首个、Shift+Tab 在首个回卷到末尾', async () => {
    const { visible } = mountHarness()
    visible.value = true
    await flush()

    const first = document.getElementById('dlg-close') as HTMLElement
    const last = document.getElementById('dlg-save') as HTMLElement

    last.focus()
    const forward = press('Tab')
    expect(forward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)

    const backward = press('Tab', { shiftKey: true })
    expect(backward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)
  })

  it('Escape 调用 close 且阻止默认行为；关闭后不再响应键盘', async () => {
    const { visible, closed } = mountHarness()
    visible.value = true
    await flush()

    const event = press('Escape')
    await flush()
    expect(event.defaultPrevented).toBe(true)
    expect(closed).toHaveBeenCalledOnce()
    expect(visible.value).toBe(false)

    press('Escape')
    expect(closed).toHaveBeenCalledOnce()
  })

  it('关闭后焦点回到打开前的元素', async () => {
    const outer = document.createElement('button')
    document.body.appendChild(outer)
    outer.focus()
    const { visible } = mountHarness()

    visible.value = true
    await flush()
    expect(document.activeElement?.id).toBe('dlg-name')

    visible.value = false
    await flush()
    expect(document.activeElement).toBe(outer)
  })

  it('restoreFocusTo 优先于打开前元素（菜单项已隐藏的场景）', async () => {
    const outer = document.createElement('button')
    const restoreTarget = document.createElement('button')
    document.body.append(outer, restoreTarget)
    outer.focus()
    const { visible } = mountHarness({ restoreFocusTo: () => restoreTarget })

    visible.value = true
    await flush()
    visible.value = false
    await flush()
    expect(document.activeElement).toBe(restoreTarget)
  })

  it('卸载时移除键盘监听，Escape 不再触发 close', async () => {
    const { visible, closed, app } = mountHarness()
    visible.value = true
    await flush()

    app.unmount()
    press('Escape')
    expect(closed).not.toHaveBeenCalled()
  })
})