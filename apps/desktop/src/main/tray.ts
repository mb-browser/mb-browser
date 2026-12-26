import type { RunningInstance } from '@mb-browser/core'
import { app, Menu, nativeImage, Tray } from 'electron'
import { existsSync } from 'node:fs'
import { platform } from 'node:os'
import { join } from 'node:path'
import { tMain } from './locale.js'
import { desktopLogger } from './logger.js'
import { showMainWindow } from './window-manager.js'

let tray: Tray | null = null
let getRunningInstances: () => RunningInstance[] = () => []
const IS_DARWIN = platform() === 'darwin'

export function configureTray(getter: () => RunningInstance[]): void {
  getRunningInstances = getter
}

/** 图标文件缺失时的兜底：16px 品牌色 droplet（绝不能用全透明图，Windows 上等于没有托盘） */
const FALLBACK_TRAY_PNG
  = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAEdSURBVDhPY2CgJXAv/5jgUfmhAl2cKOBe8j7BvezjfzAu/diALo8XuJa8T3Atef8fBRe/J84Qp8JXEc6Fb//jwPgNsc95reGQ//q7Q/7r/7iwff6LAHR9YGAff5/DNufFebucl//xYducF8/ts15KoOtnsMl4HmGT9eI/Mdg68zmmVywzns23ynj2nxhsmfHsPLp+BovUJ+8tUp/8Jxabxt9H9YZZ8qPrZsmP/hOLQWGGYoBJwoP5JgkP/hODjRMeYHrBOP6+g1Hcvf/EYMPYOxno+sFAP/rudP3ou//xYb2ou/vR9cGBfPx9Dt2I2+26kbf/Y8M6kbfn68ffF0DXhwF0gm5oaIfebNAOu7ldK+zmfhBbI+yaBbo6EAAAkwJPDhLGIikAAAAASUVORK5CYII='

function resolveTrayIcon() {
  // macOS 用模板图（黑色 + alpha，系统按亮/暗自动反色）；Windows/Linux 用彩色图，
  // 深色任务栏上黑色图标会整块消失。`@2x` 变体由 nativeImage 自动合并（得到 scaleFactors [1,2]）。
  const file = IS_DARWIN ? 'trayTemplate.png' : 'tray-win.png'
  // 打包后 __dirname 为 app.asar/out/main，第一组候选即 app.asar/resources/（electron-builder.yml 的 files 已列入）
  const candidates = [
    join(__dirname, '../../resources', file),
    join(__dirname, '../resources', file),
    // 兼容只带了模板图的旧包
    join(__dirname, '../../resources/trayTemplate.png'),
    join(__dirname, '../resources/trayTemplate.png'),
  ]
  for (const path of candidates) {
    if (existsSync(path)) {
      const image = nativeImage.createFromPath(path)
      if (!image.isEmpty()) {
        // Windows 不支持 templateImage —— 跳过
        if (IS_DARWIN)
          image.setTemplateImage(true)
        // macOS 菜单栏图标不可见时（模板图没设成 template、或 @2x 缺失导致糊）只能靠这行日志分辨
        desktopLogger.info('tray.icon', `tray icon ${file}`, {
          scales: image.getScaleFactors(),
          template: IS_DARWIN,
        })
        return image
      }
    }
  }

  desktopLogger.warn('tray.icon.fallback', 'tray icon files are missing or empty; using the built-in fallback')
  const fallback = nativeImage.createFromDataURL(FALLBACK_TRAY_PNG)
  if (IS_DARWIN)
    fallback.setTemplateImage(true)
  return fallback
}

export type TrayQuitLabelKey
  = | 'tray.quitWaitSync'
    | 'tray.quitStopsBrowsers'
    | 'tray.quit'

/**
 * 托盘菜单里「退出」的文案按实例状态变化：正在同步时退出会打断同步，
 * 有实例在跑时退出会连带关掉浏览器。这段判定抽成纯函数以便直接断言。
 */
export function resolveTrayQuitLabelKey(instances: Array<{ status: string }>): TrayQuitLabelKey {
  if (instances.some(i => i.status === 'syncing' || i.status === 'stopping'))
    return 'tray.quitWaitSync'
  if (instances.some(i => i.status === 'running' || i.status === 'starting'))
    return 'tray.quitStopsBrowsers'
  return 'tray.quit'
}

function buildTrayMenu(): Menu {
  const quitLabel = tMain(resolveTrayQuitLabelKey(getRunningInstances()))

  return Menu.buildFromTemplate([
    {
      label: tMain('tray.showPanel'),
      click: () => {
        showMainWindow()
      },
    },
    { type: 'separator' },
    {
      label: quitLabel,
      click: () => {
        app.quit()
      },
    },
  ])
}

export function refreshTrayMenu(): void {
  if (!tray)
    return
  // macOS 不挂常驻菜单（菜单在右键时现弹），没有需要刷新的对象
  if (IS_DARWIN)
    return
  tray.setContextMenu(buildTrayMenu())
}

export function installTray(): Tray | null {
  if (platform() !== 'darwin' && platform() !== 'win32' && platform() !== 'linux')
    return null

  if (tray)
    return tray

  tray = new Tray(resolveTrayIcon())
  tray.setToolTip(tMain('tray.tooltip'))

  // macOS：左键直接开面板，右键（含 ⌃+左键）现弹菜单。
  // 不给 macOS 挂常驻 contextMenu —— 挂了之后点一下会同时弹菜单又触发 click，
  // 面板和菜单一起冒出来，也违背 macOS 菜单栏图标的习惯。
  if (IS_DARWIN) {
    tray.on('click', () => {
      showMainWindow()
    })
    tray.on('right-click', () => {
      tray?.popUpContextMenu(buildTrayMenu())
    })
  }
  else {
    // Windows / Linux：左键默认弹右键菜单，额外支持双击打开面板
    tray.setContextMenu(buildTrayMenu())
    tray.on('double-click', () => {
      showMainWindow()
    })
  }

  return tray
}

export function destroyTray(): void {
  if (tray) {
    tray.destroy()
    tray = null
  }
}
