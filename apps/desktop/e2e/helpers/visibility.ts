import type { Locator } from '@playwright/test'
import { expect } from '@playwright/test'

/**
 * 视觉基线的轻量替代 —— 只验证「元素确实被渲染出来，而且尺寸像样」。
 *
 * Playwright 的 `toBeVisible()` 已经把「空盒子」挡掉了（0×0、`display:none`、
 * `visibility:hidden` 都算不可见），所以这一层真正的增量是**可见阈值**：
 * 元素被压成 0.5px 高的细条时 `toBeVisible()` 依然通过，用户却什么也看不到
 * （工具栏塌成一道边线、行被压成一条缝，是重排事故里最常见的形态）。
 *
 * 为什么不用像素快照：字体光栅化在四平台不同，一套基线只能锁一个平台；而「元素消失 /
 * 塌陷」在可见性 + 尺寸层面就能抓到，成本低两个数量级、结论与平台无关。
 */
const MIN_VISIBLE_PX = 2

export async function expectRendered(locator: Locator, label: string): Promise<void> {
  await expect(locator, `${label} 应当可见`).toBeVisible()
  const box = await locator.boundingBox()
  expect(box, `${label} 应当有布局盒（0 尺寸或未渲染）`).not.toBeNull()
  expect(box!.width, `${label} 宽度应至少 ${MIN_VISIBLE_PX}px（被压扁）`).toBeGreaterThanOrEqual(MIN_VISIBLE_PX)
  expect(box!.height, `${label} 高度应至少 ${MIN_VISIBLE_PX}px（被压扁）`).toBeGreaterThanOrEqual(MIN_VISIBLE_PX)
}
