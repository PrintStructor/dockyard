import { ref } from 'vue'

export function usePrinterProfiles() {
  const settings = ref(null)
  const loading = ref(false)

  function applyRemoteSettings(payload) {
    if (!payload || !Array.isArray(payload.printers)) return
    settings.value = {
      ...(settings.value ?? {}),
      ...payload,
    }
  }

  async function loadSettings() {
    loading.value = true
    try {
      const res = await fetch('/api/settings')
      const data = await res.json().catch(() => null)
      if (res.ok && data) applyRemoteSettings(data)
    } catch {
      // Offline cold boot; retried on reconnect.
    } finally {
      loading.value = false
    }
  }

  return {
    settings,
    loading,
    loadSettings,
    applyRemoteSettings,
  }
}
