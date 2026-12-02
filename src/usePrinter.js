import { ref, onMounted, onUnmounted } from 'vue'

export function usePrinter({ onConsole, onUpdate, onSettings, onPrompt, onReconnect, printerId = '', lite = false } = {}) {
  const status = ref(null)
  const connection = ref('connecting')
  const error = ref('')
  const updating = ref(false)

  const resolvePrinterId = () => {
    const val = typeof printerId === 'function' ? printerId() : printerId && typeof printerId === 'object' ? printerId.value : printerId
    return typeof val === 'string' ? val.trim() : ''
  }

  const buildUrl = (basePath, extraParams = {}) => {
    const params = new URLSearchParams()
    const pid = resolvePrinterId()
    if (pid) params.set('printer', pid)
    for (const [k, v] of Object.entries(extraParams)) {
      if (v != null && v !== '') params.set(k, String(v))
    }
    const qs = params.toString()
    return qs ? `${basePath}?${qs}` : basePath
  }

  let timer = null
  let controller = null
  let events = null
  let stopped = false
  let liveAt = 0
  let wasOnline = false
  let switchEpoch = 0

  function accept(data) {
    const reconnected = !wasOnline
    wasOnline = true
    status.value = data
    connection.value = 'online'
    error.value = ''
    if (reconnected) onReconnect?.()
  }

  function offline() {
    wasOnline = false
    connection.value = status.value ? 'stale' : 'offline'
    error.value = 'Keine aktuellen Druckerdaten. Verbindung prüfen und erneut versuchen.'
  }

  async function refresh() {
    if (updating.value || stopped) return
    const epoch = switchEpoch
    updating.value = true
    const reqController = new AbortController()
    controller = reqController
    const timeout = setTimeout(() => reqController.abort(), 7000)
    const started = Date.now()
    try {
      const response = await fetch(buildUrl('/api/status'), { signal: reqController.signal })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error)
      if (!stopped && epoch === switchEpoch && liveAt < started) accept(data)
    } catch {
      if (!stopped && epoch === switchEpoch && liveAt < started) offline()
    } finally {
      clearTimeout(timeout)
      if (epoch === switchEpoch) updating.value = false
    }
  }

  function connect() {
    events?.close()
    events = new EventSource(buildUrl('/api/events', lite ? { lite: '1' } : {}))
    events.addEventListener('status', event => {
      liveAt = Date.now()
      accept(JSON.parse(event.data))
    })
    events.addEventListener('ping', () => {
      liveAt = Date.now()
    })
    events.addEventListener('console', event => {
      liveAt = Date.now()
      try {
        onConsole?.(JSON.parse(event.data))
      } catch {
        // Ignore malformed console events.
      }
    })
    events.addEventListener('update', event => {
      liveAt = Date.now()
      try {
        onUpdate?.(JSON.parse(event.data))
      } catch {
        // Ignore malformed update events.
      }
    })
    events.addEventListener('settings', event => {
      try {
        onSettings?.(JSON.parse(event.data))
      } catch {
        // Ignore malformed settings events.
      }
    })
    events.addEventListener('prompt', event => {
      try {
        onPrompt?.(JSON.parse(event.data))
      } catch {
        // Ignore malformed prompt events.
      }
    })
    events.addEventListener('offline', () => {
      liveAt = 0
      offline()
    })
    events.onerror = () => {
      liveAt = 0
      offline()
    }
  }

  const visibility = () => {
    if (document.hidden) {
      events?.close()
      events = null
      liveAt = 0
      controller?.abort()
      offline()
    } else {
      connect()
      refresh()
    }
  }

  onMounted(() => {
    connect()
    refresh()
    timer = setInterval(() => {
      if (!document.hidden && Date.now() - liveAt > 4500) refresh()
    }, 3000)
    document.addEventListener('visibilitychange', visibility)
  })

  onUnmounted(() => {
    stopped = true
    clearInterval(timer)
    controller?.abort()
    events?.close()
    document.removeEventListener('visibilitychange', visibility)
  })

  function resetForPrinterSwitch({ reconnectSse = false } = {}) {
    switchEpoch += 1
    controller?.abort()
    controller = null
    updating.value = false
    wasOnline = false
    liveAt = 0
    status.value = null
    connection.value = 'connecting'
    error.value = ''
    if (reconnectSse) connect()
    refresh()
  }

  return { status, connection, error, updating, refresh, resetForPrinterSwitch }
}
