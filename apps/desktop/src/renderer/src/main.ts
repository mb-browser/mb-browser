import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { LOG_EVENTS, resolveLocale, resolveLocaleFromLanguages } from '@mb-browser/shared'
import '@unocss/reset/tailwind.css'
import 'virtual:uno.css'
import './styles/design-tokens/default.css'
import './styles/design-tokens/dark.css'
import './styles/theme.css'
import './styles/ui.css'
import App from './App.vue'
import { initDesktopI18n } from './plugins/i18n'
import { router } from './router'
import { reportRendererError } from './renderer-log'
// 尽早同步 html.dark，减少首屏闪烁
import './composables/useTheme'

window.addEventListener('error', (event) => {
  // 资源加载等没有 error 对象的事件不记，避免噪音
  if (event.error)
    reportRendererError(LOG_EVENTS.rendererError, event.error, {
      filename: event.filename,
      lineno: event.lineno,
      colno: event.colno,
    })
})

window.addEventListener('unhandledrejection', (event) => {
  reportRendererError(LOG_EVENTS.rendererError, event.reason)
})

async function bootstrap(): Promise<void> {
  let locale = resolveLocaleFromLanguages(
    typeof navigator !== 'undefined' ? [navigator.language] : [],
    'zh',
  )

  if (window.mbBrowser) {
    const settings = await window.mbBrowser.getSettings()
    locale = resolveLocale(settings.locale, locale)
  }

  const app = createApp(App)
  app.config.errorHandler = (err, _instance, info) => {
    reportRendererError(LOG_EVENTS.rendererError, err, { info })
  }
  app.use(createPinia())
  app.use(initDesktopI18n(locale))
  app.use(router)
  app.mount('#app')
}

void bootstrap().catch((err) => {
  reportRendererError(LOG_EVENTS.rendererBootstrapFail, err)
  console.error('[renderer] bootstrap failed', err)
})
