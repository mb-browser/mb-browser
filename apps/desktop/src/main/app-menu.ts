import type { MenuItemConstructorOptions } from 'electron'
import { app, dialog, Menu } from 'electron'
import { tMain } from './locale.js'

export type MenuTranslate = (key: string, params?: Record<string, string>) => string

export interface MenuTemplateOptions {
  platform: NodeJS.Platform | string
  t: MenuTranslate
  appName: string
  /** 点「退出」时做什么（Windows/Linux 的 File 菜单） */
  quit: () => void
  /** 点「关于」时做什么 */
  about: () => void
}

function editMenu(t: MenuTranslate): MenuItemConstructorOptions {
  return {
    label: t('menu.edit'),
    submenu: [
      { label: t('menu.undo'), role: 'undo' },
      { label: t('menu.redo'), role: 'redo' },
      { type: 'separator' },
      { label: t('menu.cut'), role: 'cut' },
      { label: t('menu.copy'), role: 'copy' },
      { label: t('menu.paste'), role: 'paste' },
      { label: t('menu.selectAll'), role: 'selectAll' },
    ],
  }
}

function viewMenu(t: MenuTranslate): MenuItemConstructorOptions {
  return {
    label: t('menu.view'),
    submenu: [
      { label: t('menu.reload'), role: 'reload' },
      { label: t('menu.forceReload'), role: 'forceReload' },
      { label: t('menu.toggleDevTools'), role: 'toggleDevTools' },
      { type: 'separator' },
      { label: t('menu.resetZoom'), role: 'resetZoom' },
      { label: t('menu.zoomIn'), role: 'zoomIn' },
      { label: t('menu.zoomOut'), role: 'zoomOut' },
      { type: 'separator' },
      { label: t('menu.toggleFullscreen'), role: 'togglefullscreen' },
    ],
  }
}

function windowMenu(t: MenuTranslate, darwin: boolean): MenuItemConstructorOptions {
  const submenu: MenuItemConstructorOptions[] = [
    { label: t('menu.minimize'), role: 'minimize' },
    { label: t('menu.zoom'), role: 'zoom' },
  ]
  // macOS 多一个「前置全部窗口」
  if (darwin)
    submenu.push({ type: 'separator' }, { label: t('menu.front'), role: 'front' })
  return { label: t('menu.window'), submenu }
}

/**
 * 组装菜单模板。抽成纯函数是为了能直接断言结构：`role` 拼错、加速键丢失、
 * 分隔符错位这类问题都不会让构建失败，只会让菜单悄悄变得不对。
 */
export function buildMenuTemplate(options: MenuTemplateOptions): MenuItemConstructorOptions[] {
  const { t, appName, about, quit } = options
  const darwin = options.platform === 'darwin'

  if (darwin) {
    return [
      {
        label: appName,
        submenu: [
          { label: t('menu.about', { app: appName }), click: about },
          { type: 'separator' },
          { label: t('menu.services'), role: 'services', submenu: [] },
          { type: 'separator' },
          { label: t('menu.hide', { app: appName }), role: 'hide' },
          { label: t('menu.hideOthers'), role: 'hideOthers' },
          { label: t('menu.unhide'), role: 'unhide' },
          { type: 'separator' },
          { label: t('menu.quit', { app: appName }), accelerator: 'Cmd+Q', role: 'quit' },
        ],
      },
      editMenu(t),
      viewMenu(t),
      windowMenu(t, true),
    ]
  }

  return [
    {
      label: t('menu.file'),
      submenu: [
        { type: 'separator' },
        { label: t('menu.quit', { app: appName }), accelerator: 'Alt+F4', click: quit },
      ],
    },
    editMenu(t),
    viewMenu(t),
    windowMenu(t, false),
    {
      label: t('menu.help'),
      submenu: [{ label: t('menu.about', { app: appName }), click: about }],
    },
  ]
}

function showAboutDialog(): void {
  dialog.showMessageBox({
    type: 'info',
    title: tMain('menu.about', { app: app.name }),
    message: app.name,
    detail: tMain('menu.aboutDetail', { version: app.getVersion() }),
  })
}

export function installAppMenu(): void {
  const menu = Menu.buildFromTemplate(
    buildMenuTemplate({
      platform: process.platform,
      t: tMain,
      appName: app.name,
      quit: () => app.quit(),
      about: showAboutDialog,
    }),
  )
  Menu.setApplicationMenu(menu)
}
