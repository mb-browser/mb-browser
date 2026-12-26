import { describe, expect, it, vi } from 'vitest'

/**
 * 菜单模板出错不会让构建失败，只会让菜单悄悄变样：role 拼错就成一个死项、
 * 加速键丢了就少一个快捷键、分隔符错位就出现连续两条横线。这里直接断言结构。
 */

vi.mock('electron', () => ({
  app: {
    name: 'MB Browser',
    getVersion: () => '0.1.0',
    getLocale: () => 'zh-CN',
    quit: vi.fn(),
  },
  dialog: { showMessageBox: vi.fn() },
  Menu: {
    buildFromTemplate: (template: unknown) => template,
    setApplicationMenu: vi.fn(),
  },
}))

vi.mock('./locale.js', () => ({
  tMain: (key: string) => key,
}))

const { buildMenuTemplate } = await import('./app-menu')

const t = (key: string) => key

function template(platform: string, hooks: { quit?: () => void; about?: () => void } = {}) {
  return buildMenuTemplate({
    platform,
    t,
    appName: 'MB Browser',
    quit: hooks.quit ?? (() => {}),
    about: hooks.about ?? (() => {}),
  })
}

type Item = {
  label?: string
  role?: string
  type?: string
  accelerator?: string
  click?: () => void
  submenu?: Item[]
}

function topLabels(platform: string) {
  return template(platform).map(item => (item as Item).label)
}

function submenuOf(platform: string, index: number) {
  return (template(platform)[index] as Item).submenu as Item[]
}

function rolesOf(items: Item[]) {
  return items.filter(item => item.role).map(item => item.role)
}

/** Electron 认得的 role；写在数组里是为了让 `togglefullscreen` 这种全小写的拼写不被“顺手修正” */
const ALLOWED_ROLES = new Set([
  'undo', 'redo', 'cut', 'copy', 'paste', 'selectAll',
  'reload', 'forceReload', 'toggleDevTools',
  'resetZoom', 'zoomIn', 'zoomOut', 'togglefullscreen',
  'minimize', 'zoom', 'front', 'window',
  'services', 'hide', 'hideOthers', 'unhide', 'quit', 'about',
])

describe('app menu template', () => {
  it('puts the app name first on macOS', () => {
    expect(topLabels('darwin')).toEqual(['MB Browser', 'menu.edit', 'menu.view', 'menu.window'])
  })

  it('uses File/Edit/View/Window/Help elsewhere', () => {
    expect(topLabels('win32')).toEqual([
      'menu.file',
      'menu.edit',
      'menu.view',
      'menu.window',
      'menu.help',
    ])
  })

  it('builds the macOS app menu with the standard roles and Cmd+Q', () => {
    const appMenu = submenuOf('darwin', 0)

    expect(rolesOf(appMenu)).toEqual(['services', 'hide', 'hideOthers', 'unhide', 'quit'])
    const quit = appMenu.find(item => item.role === 'quit')
    expect(quit?.accelerator).toBe('Cmd+Q')
  })

  it('wires the macOS "about" item to the about handler', () => {
    const about = vi.fn()
    const appMenu = (template('darwin', { about })[0] as Item).submenu as Item[]

    appMenu[0].click?.()
    expect(about).toHaveBeenCalledOnce()
  })

  it('gives Windows/Linux a File menu whose quit item is Alt+F4 and calls back', () => {
    const quit = vi.fn()
    const fileMenu = (template('linux', { quit })[0] as Item).submenu as Item[]
    const quitItem = fileMenu.find(item => item.type !== 'separator')

    expect(quitItem?.accelerator).toBe('Alt+F4')
    quitItem?.click?.()
    expect(quit).toHaveBeenCalledOnce()
  })

  it('only offers "bring all to front" on macOS', () => {
    expect(rolesOf(submenuOf('darwin', 3))).toContain('front')
    expect(rolesOf(submenuOf('win32', 3))).not.toContain('front')
  })

  it('keeps the same edit and view roles on both platforms', () => {
    const editRoles = ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']
    const viewRoles = [
      'reload',
      'forceReload',
      'toggleDevTools',
      'resetZoom',
      'zoomIn',
      'zoomOut',
      'togglefullscreen',
    ]

    expect(rolesOf(submenuOf('darwin', 1))).toEqual(editRoles)
    expect(rolesOf(submenuOf('win32', 1))).toEqual(editRoles)
    expect(rolesOf(submenuOf('darwin', 2))).toEqual(viewRoles)
    expect(rolesOf(submenuOf('win32', 2))).toEqual(viewRoles)
  })

  it('only uses roles Electron knows about', () => {
    for (const platform of ['darwin', 'win32', 'linux']) {
      const walk = (items: Item[]) => {
        for (const item of items) {
          if (item.role) expect(ALLOWED_ROLES.has(item.role)).toBe(true)
          if (item.submenu) walk(item.submenu)
        }
      }
      walk(template(platform) as Item[])
    }
  })

  it('gives every item a label except separators', () => {
    for (const platform of ['darwin', 'win32']) {
      const walk = (items: Item[]) => {
        for (const item of items) {
          if (item.type !== 'separator') expect(item.label?.length ?? 0).toBeGreaterThan(0)
          if (item.submenu) walk(item.submenu)
        }
      }
      walk(template(platform) as Item[])
    }
  })

  it('builds a fresh template on every call', () => {
    // click 每次都会新建闭包，所以比较两次结构时要传同一组回调
    const hooks = { quit: () => {}, about: () => {} }
    expect(template('darwin', hooks)).not.toBe(template('darwin', hooks))
    expect(template('darwin', hooks)).toEqual(template('darwin', hooks))
  })
})
