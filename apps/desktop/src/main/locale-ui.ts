import { installAppMenu } from './app-menu.js'
import { refreshTrayMenu } from './tray.js'

export function refreshMainLocaleUi(): void {
  installAppMenu()
  refreshTrayMenu()
}
