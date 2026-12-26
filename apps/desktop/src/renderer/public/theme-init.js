// 在 Vue 启动前同步主题，避免 FOUC（与 useTheme 存储键一致）。
// 从 index.html 内联脚本移出，以便 CSP 禁止内联脚本。
;(function () {
  try {
    var stored = localStorage.getItem('mb-browser-theme')
    var dark = stored === 'dark'
      || (stored !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches)
    document.documentElement.classList.toggle('dark', dark)
    document.documentElement.dataset.theme = 'default'
  }
  catch (_) {}
})()
