import { createApp } from 'vue'
import '@fontsource/onest/latin-400.css'
import '@fontsource/onest/latin-600.css'
import '@fontsource/onest/latin-700.css'
import { isTouchAppMode, resolveTouchConfig } from './touch/touch-config.mjs'
import { ensureLanguageLoaded, language, setLanguage } from './i18n.mjs'

async function boot() {
  const search = typeof globalThis.location !== 'undefined' ? globalThis.location.search : ''
  const touchMode = isTouchAppMode(search)
  if (touchMode) {
    const cfg = resolveTouchConfig(search)
    if (cfg.lang === 'de' || cfg.lang === 'en') setLanguage(cfg.lang)
    await ensureLanguageLoaded(language.value)
    const [{ default: TouchApp }] = await Promise.all([
      import('./touch/TouchApp.vue'),
      import('./touch/touch.css'),
    ])
    createApp(TouchApp).mount('#app')
    return
  }

  await ensureLanguageLoaded(language.value)
  const [{ default: App }] = await Promise.all([
    import('./App.vue'),
    import('./style.css'),
  ])
  createApp(App).mount('#app')
}

boot()
