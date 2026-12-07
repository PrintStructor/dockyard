<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  Home,
  Flame,
  Move,
  Printer,
  SlidersHorizontal,
  OctagonX,
  Wifi,
  WifiOff,
  AlertTriangle,
  RotateCw,
  Power,
  Check,
  X,
  Loader2,
  Save,
  ChevronDown,
  Layers,
} from '@lucide/vue'
import { t, language, locale, setLanguage, setDocumentTitle } from '../i18n.mjs'
import { computePrinterTheme, themeStyleVars } from '../theme-accent.mjs'
import { auxActionReason } from '../aux-action-state.mjs'
import { usePrinter } from '../usePrinter.js'
import { useControls } from '../useControls.js'
import { usePrinterProfiles } from '../usePrinterProfiles.js'
import PromptDialog from '../components/PromptDialog.vue'
import TouchHome from './TouchHome.vue'
import TouchHeat from './TouchHeat.vue'
import TouchMove from './TouchMove.vue'
import TouchPrint from './TouchPrint.vue'
import TouchMore from './TouchMore.vue'
import TouchNumpad from './TouchNumpad.vue'
import TouchScreensaver from './TouchScreensaver.vue'
import { resolveTouchConfig, withPrinterParam, buildDesktopExitUrl, computeDimScrimOpacity } from './touch-config.mjs'

const touchConfig = resolveTouchConfig(typeof globalThis.location !== 'undefined' ? globalThis.location.search : '')
if (touchConfig.lang) setLanguage(touchConfig.lang)

const profilesStore = usePrinterProfiles()
const activePrinterOverride = ref(touchConfig.printerId || '')
const scopedPrinterId = computed(() => activePrinterOverride.value || '')

const activePrompt = ref(null)
const activeTab = ref('home') // 'home' | 'heat' | 'move' | 'print' | 'more'
const moveInitialMode = ref('axes')
const printerPickerOpen = ref(false)
const localToast = ref(null)
let localToastTimer = null

// Backlight, Software Dimming & Night-Dim state (persisted across kiosk reloads)
const BRIGHTNESS_STORAGE_KEY = 'dockyard.touch.brightness'
const BRIGHTNESS_MODE_KEY = 'dockyard.touch.brightnessMode'
const SLEEP_BACKLIGHT_OFF_KEY = 'dockyard.touch.sleepBacklightOff'

function readStoredBrightness() {
  try {
    const raw = Number(globalThis.localStorage?.getItem(BRIGHTNESS_STORAGE_KEY))
    if (Number.isFinite(raw) && raw >= 15 && raw <= 100) return Math.round(raw)
  } catch {}
  return 100
}

function readStoredBrightnessMode() {
  try {
    const raw = String(globalThis.localStorage?.getItem(BRIGHTNESS_MODE_KEY) || '')
    if (raw === 'hw' || raw === 'soft') return raw
  } catch {}
  return 'soft'
}

function readStoredSleepBacklightOff() {
  try {
    return globalThis.localStorage?.getItem(SLEEP_BACKLIGHT_OFF_KEY) === '1'
  } catch {}
  return false
}

const backlightState = ref({ available: false, writable: false, brightness: null, power: null })
const displayBrightness = ref(readStoredBrightness())
const brightnessMode = ref(readStoredBrightnessMode()) // 'soft' (universal black scrim) | 'hw' (sysfs DSI-PWM)
const sleepBacklightOff = ref(readStoredSleepBacklightOff()) // false = keep clock screensaver visible; true = cut DSI LED in idle standby
const nightDim = ref(false)
let brightnessBeforeNightDim = 100

const effectiveBrightness = computed(() => (nightDim.value ? 15 : displayBrightness.value))
const hasHardwarePwm = computed(
  () =>
    Boolean(backlightState.value?.available && backlightState.value?.writable) &&
    (backlightState.value?.max ?? 0) > 1,
)
const usingHardwarePwm = computed(() => brightnessMode.value === 'hw' && hasHardwarePwm.value)

async function loadBacklight() {
  try {
    const res = await fetch('/api/system/backlight', { signal: AbortSignal.timeout(4000) })
    if (!res.ok) return
    const data = await res.json().catch(() => null)
    if (data && typeof data === 'object') {
      backlightState.value = data
      if (data.available && data.writable) {
        if (brightnessMode.value === 'hw' && (data.max ?? 0) > 1) {
          if (data.power !== 'on' || data.brightness !== effectiveBrightness.value) {
            applyBacklight({ brightness: effectiveBrightness.value, power: 'on' })
          }
        } else {
          if (brightnessMode.value === 'hw' && (data.max ?? 0) <= 1) {
            brightnessMode.value = 'soft'
            try {
              globalThis.localStorage?.setItem(BRIGHTNESS_MODE_KEY, 'soft')
            } catch {}
          }
          if (data.power !== 'on' || (data.brightness != null && data.brightness < 100)) {
            // Keep panel LED at 100% while awake in Soft-Dim mode so PWM panels never double-dim.
            applyBacklight({ brightness: 100, power: 'on' })
          }
        }
      }
    }
  } catch {
    // Backlight sysfs is optional (e.g. non-Pi hosts).
  }
}

async function applyBacklight(patch, { notifyError = false } = {}) {
  if (!backlightState.value?.available || !backlightState.value?.writable) return false
  try {
    const res = await fetch('/api/system/backlight', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cockpit-Request': '1' },
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout(4000),
    })
    const data = await res.json().catch(() => null)
    if (!res.ok) {
      if (notifyError) {
        showLocalToast({ ok: false, message: data?.error || t('Backlight konnte nicht geändert werden.') })
      }
      return false
    }
    if (data && typeof data === 'object') backlightState.value = data
    return true
  } catch {
    if (notifyError) {
      showLocalToast({ ok: false, message: t('Backlight konnte nicht geändert werden.') })
    }
    return false
  }
}

function saveBrightnessPref(value) {
  try {
    globalThis.localStorage?.setItem(BRIGHTNESS_STORAGE_KEY, String(value))
  } catch {}
}

function setDisplayBrightness(level) {
  const next = Math.max(15, Math.min(100, Math.round(Number(level) || 100)))
  displayBrightness.value = next
  saveBrightnessPref(next)
  if (next > 15) nightDim.value = false
  if (usingHardwarePwm.value) {
    applyBacklight({ brightness: next, power: 'on' }, { notifyError: true })
  } else if (
    backlightState.value?.available &&
    backlightState.value?.writable &&
    (backlightState.value.power !== 'on' || (backlightState.value.brightness ?? 100) < 100)
  ) {
    applyBacklight({ brightness: 100, power: 'on' })
  }
}

function setBrightnessMode(mode) {
  const next = mode === 'hw' ? 'hw' : 'soft'
  brightnessMode.value = next
  try {
    globalThis.localStorage?.setItem(BRIGHTNESS_MODE_KEY, next)
  } catch {}
  if (backlightState.value?.available && backlightState.value?.writable) {
    applyBacklight(
      { brightness: next === 'hw' ? effectiveBrightness.value : 100, power: 'on' },
      { notifyError: next === 'hw' },
    )
  }
}

function toggleSleepBacklightOff() {
  sleepBacklightOff.value = !sleepBacklightOff.value
  try {
    globalThis.localStorage?.setItem(SLEEP_BACKLIGHT_OFF_KEY, sleepBacklightOff.value ? '1' : '0')
  } catch {}
}

function toggleNightDim() {
  if (!nightDim.value) {
    brightnessBeforeNightDim = displayBrightness.value > 15 ? displayBrightness.value : 100
    nightDim.value = true
  } else {
    nightDim.value = false
    if (displayBrightness.value <= 15) {
      displayBrightness.value = brightnessBeforeNightDim
      saveBrightnessPref(brightnessBeforeNightDim)
    }
  }
  if (usingHardwarePwm.value) {
    applyBacklight({ brightness: effectiveBrightness.value, power: 'on' }, { notifyError: true })
  }
}

const { status, connection, refresh, resetForPrinterSwitch } = usePrinter({
  printerId: scopedPrinterId,
  lite: true,
  onReconnect: () => {
    if (!profilesStore.settings.value) profilesStore.loadSettings()
    loadPresets()
  },
  onSettings: payload => {
    if (!payload || typeof payload !== 'object') return
    profilesStore.applyRemoteSettings(payload)
    // Reset when unpinned printer switched OR when even a pinned printer's URL changed
    const shouldReset =
      payload.printerUrlChanged || (!activePrinterOverride.value && payload.activePrinterChanged)
    if (shouldReset) {
      activePrompt.value = null
      clearFeedback()
      resetForPrinterSwitch({ reconnectSse: Boolean(payload.printerUrlChanged) })
      loadPresets()
    }
  },
  onPrompt: payload => {
    activePrompt.value = payload?.open ? payload : null
    if (payload?.open) wakeFromScreensaver(false)
  },
})

const { pending, stopping, feedback, send, syncServerResult, clearFeedback } = useControls(refresh, {
  printerId: scopedPrinterId,
})

watch(
  () => status.value?.control?.lastResult,
  result => syncServerResult(result),
)

const online = computed(() => connection.value === 'online')
const printersList = computed(() => profilesStore.settings.value?.printers ?? [])
const canWrite = computed(() => profilesStore.settings.value?.runtime?.canWrite !== false)

const currentPrinterProfile = computed(() => {
  const list = printersList.value
  if (activePrinterOverride.value) {
    const found = list.find(p => p.id === activePrinterOverride.value)
    if (found) return found
  }
  return profilesStore.settings.value?.activePrinter ?? list[0] ?? null
})

const printerName = computed(
  () => String(currentPrinterProfile.value?.name || status.value?.printerName || 'DOCKYARD').trim(),
)
const activeAccentColor = computed(() => currentPrinterProfile.value?.model?.accentColor ?? '#c5f76b')
const activeThemeVars = computed(() => themeStyleVars(activeAccentColor.value))

watch(
  activeThemeVars,
  vars => {
    if (typeof document === 'undefined') return
    const rootStyle = document.documentElement.style
    for (const [key, val] of Object.entries(vars)) rootStyle.setProperty(key, val)
  },
  { immediate: true },
)

watch(
  [language, printerName, () => Boolean(status.value?.isToolchanger)],
  ([lang, name, tc]) => setDocumentTitle(lang, name, tc),
  { immediate: true },
)

// Preheat presets
const DEFAULT_PRESETS = [
  { name: 'PLA', bed: 60, tools: [210] },
  { name: 'PETG', bed: 80, tools: [240] },
  { name: 'ABS', bed: 110, tools: [255] },
]
const presets = ref(DEFAULT_PRESETS)
let presetsAbort = null
let presetsEpoch = 0

async function loadPresets() {
  presetsAbort?.abort()
  const controller = new AbortController()
  presetsAbort = controller
  const epoch = ++presetsEpoch
  const timer = setTimeout(() => controller.abort(), 6000)
  try {
    const res = await fetch(withPrinterParam('/api/presets', scopedPrinterId.value), {
      signal: controller.signal,
    })
    if (!res.ok || epoch !== presetsEpoch) return
    const data = await res.json().catch(() => null)
    if (epoch !== presetsEpoch) return
    if (Array.isArray(data?.presets) && data.presets.length) presets.value = data.presets
  } catch {
    // Keep safe defaults
  } finally {
    clearTimeout(timer)
    if (presetsAbort === controller) presetsAbort = null
  }
}

watch(feedback, next => {
  if (next) {
    localToast.value = null
    clearTimeout(localToastTimer)
  }
})

function showLocalToast(item) {
  clearTimeout(localToastTimer)
  localToast.value = item
  if (item?.ok) {
    localToastTimer = setTimeout(() => {
      if (localToast.value === item) localToast.value = null
    }, 3600)
  }
}

const activeToast = computed(() => localToast.value ?? feedback.value)
function dismissToast() {
  localToast.value = null
  clearFeedback()
}

// Auto-switch to Home (Active Print HUD) when a print starts
const isPrintActive = computed(() => online.value && ['printing', 'paused'].includes(status.value?.printState))
watch(isPrintActive, (nowActive, wasActive) => {
  if (nowActive && !wasActive) {
    wakeFromScreensaver(false)
    activeTab.value = 'home'
  }
})

function navigateTab(nextTab, sub = '') {
  if (nextTab === 'move' && sub) moveInitialMode.value = sub
  activeTab.value = nextTab
}

// Shared TouchNumpad modal state
const numpad = ref({
  open: false,
  title: '',
  unit: '°C',
  initialValue: '',
  min: 0,
  max: 300,
  allowDecimal: false,
  confirmPresets: false,
  presets: [],
  onConfirm: null,
})

function openNumpad(cfg) {
  numpad.value = {
    open: true,
    title: cfg.title || '',
    unit: cfg.unit ?? '°C',
    initialValue: cfg.initialValue ?? '',
    min: cfg.min ?? 0,
    max: cfg.max ?? 300,
    allowDecimal: Boolean(cfg.allowDecimal),
    confirmPresets: Boolean(cfg.confirmPresets),
    presets: Array.isArray(cfg.presets) ? cfg.presets : [],
    onConfirm: typeof cfg.onConfirm === 'function' ? cfg.onConfirm : null,
  }
}

function closeNumpad() {
  numpad.value = { ...numpad.value, open: false, onConfirm: null }
}

async function confirmNumpad(value) {
  const cb = numpad.value.onConfirm
  closeNumpad()
  if (cb) await cb(value)
}

// Safety / Recovery states
const klipperNeedsRecovery = computed(
  () => online.value && Boolean(status.value?.klipperState) && status.value.klipperState !== 'ready',
)
const showToolchangerError = computed(
  () => online.value && status.value?.isToolchanger && status.value?.toolchangerState === 'error',
)
const showToolchangerWarning = computed(
  () =>
    online.value &&
    status.value?.isToolchanger &&
    !showToolchangerError.value &&
    (status.value?.detectionConflict ||
      status.value?.detectionMismatch ||
      status.value?.toolchangerState === 'uninitialized'),
)

const tcRecoverReason = computed(() => auxActionReason(status.value, 'initialize_recover', online.value, pending.value))
const tcInitReason = computed(() => auxActionReason(status.value, 'initialize', online.value, pending.value))
const confirmTcRecover = ref(false)
const confirmTcInit = ref(false)
const confirmRestart = ref('')
const restarting = ref(false)
const recoveryChecked = ref(false)
const recoveryPowerDevices = ref([])
let safetyTimer = null

async function loadRecoveryPowerDevices() {
  try {
    const res = await fetch(withPrinterParam('/api/system/power', scopedPrinterId.value), {
      signal: AbortSignal.timeout(4000),
    })
    if (!res.ok) return
    const data = await res.json().catch(() => null)
    recoveryPowerDevices.value = data?.available && Array.isArray(data.devices) ? data.devices : []
  } catch {
    recoveryPowerDevices.value = []
  }
}

watch(klipperNeedsRecovery, needs => {
  if (needs) {
    wakeFromScreensaver(false)
    activePrompt.value = null
    closeNumpad()
    loadRecoveryPowerDevices()
  }
})

watch(showToolchangerError, hasError => {
  if (hasError) wakeFromScreensaver(false)
})

async function toggleRecoveryPower(dev) {
  if (!canWrite.value || restarting.value) return
  const key = `pwr:${dev.device}`
  if (confirmRestart.value !== key) {
    armSafetyConfirm(() => {
      confirmRestart.value = key
    })
    return
  }
  resetSafetyConfirms()
  restarting.value = true
  try {
    const headers = { 'Content-Type': 'application/json', 'X-Cockpit-Request': '1' }
    if (scopedPrinterId.value) headers['X-Dockyard-Printer'] = scopedPrinterId.value
    const res = await fetch(withPrinterParam('/api/system/power', scopedPrinterId.value), {
      method: 'POST',
      headers,
      body: JSON.stringify({ device: dev.device, action: dev.status === 'on' ? 'off' : 'on' }),
      signal: AbortSignal.timeout(10_000),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || 'Schalten fehlgeschlagen.')
    showLocalToast({ ok: true, message: data.message || `${dev.device} geschaltet.` })
    loadRecoveryPowerDevices()
    refresh()
  } catch (err) {
    showLocalToast({ ok: false, message: err.message || 'Schalten fehlgeschlagen.' })
  } finally {
    restarting.value = false
  }
}

function resetSafetyConfirms() {
  confirmTcRecover.value = false
  confirmTcInit.value = false
  confirmRestart.value = ''
  clearTimeout(safetyTimer)
  safetyTimer = null
}

function armSafetyConfirm(setter) {
  clearTimeout(safetyTimer)
  setter()
  safetyTimer = setTimeout(resetSafetyConfirms, 6000)
}

async function triggerRestart(target) {
  if (!canWrite.value || restarting.value) return
  if (confirmRestart.value !== target) {
    armSafetyConfirm(() => {
      confirmRestart.value = target
    })
    return
  }
  resetSafetyConfirms()
  restarting.value = true
  try {
    const headers = { 'Content-Type': 'application/json', 'X-Cockpit-Request': '1' }
    if (scopedPrinterId.value) headers['X-Dockyard-Printer'] = scopedPrinterId.value
    const res = await fetch(withPrinterParam('/api/system/service/restart', scopedPrinterId.value), {
      method: 'POST',
      headers,
      body: JSON.stringify({ target }),
      signal: AbortSignal.timeout(12_000),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || 'Neustart fehlgeschlagen.')
    showLocalToast({ ok: true, message: data.message || 'Neustart ausgelöst.' })
    refresh()
  } catch (err) {
    showLocalToast({ ok: false, message: err.message || 'Neustart fehlgeschlagen.' })
  } finally {
    restarting.value = false
  }
}

async function handleTcRecover() {
  if (tcRecoverReason.value) return
  if (!confirmTcRecover.value) {
    armSafetyConfirm(() => {
      confirmTcRecover.value = true
    })
    return
  }
  resetSafetyConfirms()
  await send({ action: 'initialize_recover' })
}

async function handleTcInit() {
  if (tcInitReason.value) return
  if (!confirmTcInit.value) {
    armSafetyConfirm(() => {
      confirmTcInit.value = true
    })
    return
  }
  resetSafetyConfirms()
  await send({ action: 'initialize' })
}

async function acknowledgeUncertain() {
  if (!recoveryChecked.value || pending.value || !online.value) return
  await send({ action: 'acknowledge' })
  recoveryChecked.value = false
}

// Top bar Save Config quick button (2-step confirm)
const showSaveConfigPill = computed(
  () => online.value && status.value?.klipperState === 'ready' && status.value?.saveConfigPending === true && !isPrintActive.value,
)
const confirmSaveConfig = ref(false)
let saveConfigTimer = null
function handleSaveConfigPill() {
  if (!showSaveConfigPill.value || pending.value) return
  if (!confirmSaveConfig.value) {
    confirmSaveConfig.value = true
    clearTimeout(saveConfigTimer)
    saveConfigTimer = setTimeout(() => {
      confirmSaveConfig.value = false
    }, 6000)
    return
  }
  confirmSaveConfig.value = false
  clearTimeout(saveConfigTimer)
  saveConfigTimer = null
  send({ action: 'save_config' })
}

// Active job elapsed timer + topbar clock (updated every 15s unless job active)
const activeJob = computed(() => {
  const j = status.value?.control?.job
  return j && !j.uncertain ? j : null
})
const nowTick = ref(Date.now())
const activeJobElapsed = computed(() => {
  if (!activeJob.value?.startedAt) return ''
  const secs = Math.max(0, Math.floor((nowTick.value - new Date(activeJob.value.startedAt).getTime()) / 1000))
  return `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`
})
const topClock = computed(() =>
  new Date(nowTick.value).toLocaleTimeString(locale.value, { hour: '2-digit', minute: '2-digit' }),
)
const allHomed = computed(() => ['x', 'y', 'z'].every(a => status.value?.homedAxes?.includes(a)))

// Local printer switcher (never alters Desktop global activePrinter when unlocked!)
function selectLocalPrinter(printer) {
  printerPickerOpen.value = false
  if (!printer?.id || printer.id === currentPrinterProfile.value?.id) return
  activePrinterOverride.value = printer.id
  activePrompt.value = null
  clearFeedback()
  resetForPrinterSwitch({ reconnectSse: true })
  loadPresets()
}

function printerDotColor(printer) {
  return computePrinterTheme(printer?.model?.accentColor).accent
}

function exitToDesktop() {
  if (touchConfig.locked || typeof globalThis.location === 'undefined') return
  globalThis.location.href = buildDesktopExitUrl(globalThis.location.href)
}

// Screensaver + First-Tap-Wake-Guard + Hardware Backlight integration
const sleeping = ref(false)
const wakeShieldActive = ref(false)
let lastActivityAt = Date.now()
let idleCheckTimer = null
let wakeShieldTimer = null
let clockTickCount = 0

const dimScrimOpacity = computed(() =>
  computeDimScrimOpacity(effectiveBrightness.value, {
    sleeping: sleeping.value,
    useHardwarePwm: usingHardwarePwm.value,
  }),
)

function markActivity() {
  lastActivityAt = Date.now()
}

function triggerSleep() {
  if (klipperNeedsRecovery.value || showToolchangerError.value || status.value?.control?.job?.uncertain) return
  closeNumpad()
  printerPickerOpen.value = false
  sleeping.value = true
  // Hardware backlight: by default keep backlight ON so the clock screensaver stays visible!
  // Only cut DSI LED power when user explicitly enables "Standby: Aus" (and no print is running).
  if (backlightState.value?.available && backlightState.value?.writable) {
    if (sleepBacklightOff.value && !isPrintActive.value) {
      applyBacklight({ power: 'off' })
    } else if (usingHardwarePwm.value) {
      applyBacklight({ brightness: 15, power: 'on' })
    }
  }
}

function wakeFromScreensaver(useGuard = true) {
  if (!sleeping.value) return
  sleeping.value = false
  lastActivityAt = Date.now()
  if (backlightState.value?.available && backlightState.value?.writable) {
    applyBacklight({ brightness: usingHardwarePwm.value ? effectiveBrightness.value : 100, power: 'on' })
  }
  if (useGuard) {
    wakeShieldActive.value = true
    clearTimeout(wakeShieldTimer)
    wakeShieldTimer = setTimeout(() => {
      wakeShieldActive.value = false
    }, 380)
  }
}

onMounted(() => {
  profilesStore.loadSettings().then(() => loadPresets())
  loadBacklight()
  idleCheckTimer = setInterval(() => {
    clockTickCount += 1
    if (activeJob.value || clockTickCount % 15 === 0) nowTick.value = Date.now()
    if (
      touchConfig.sleepSeconds > 0 &&
      !sleeping.value &&
      !klipperNeedsRecovery.value &&
      !showToolchangerError.value &&
      !activePrompt.value?.open &&
      !activeJob.value &&
      !status.value?.control?.job?.uncertain &&
      !numpad.value.open &&
      Date.now() - lastActivityAt >= touchConfig.sleepSeconds * 1000
    ) {
      // Allow auto-sleep in idle, OR auto night-dim during active prints if Night-Dim is enabled!
      if (!isPrintActive.value || nightDim.value) {
        triggerSleep()
      }
    }
  }, 1000)
})

onBeforeUnmount(() => {
  presetsAbort?.abort()
  clearInterval(idleCheckTimer)
  clearTimeout(wakeShieldTimer)
  clearTimeout(localToastTimer)
  clearTimeout(safetyTimer)
  clearTimeout(saveConfigTimer)
})

// Top-bar quick telemetry
const activeToolObj = computed(() => {
  const idx = Number.isInteger(status.value?.active) && status.value.active >= 0 ? status.value.active : 0
  return status.value?.tools?.[idx] ?? status.value?.tools?.[0] ?? null
})
const progressPercent = computed(() =>
  Number.isFinite(status.value?.progress) ? Math.round(Math.max(0, Math.min(1, status.value.progress)) * 100) : null,
)
const topStatusText = computed(() => {
  if (connection.value === 'connecting' && !status.value) return t('Verbindet …')
  if (!online.value) return t('Offline')
  if (status.value?.printState === 'printing') {
    return progressPercent.value != null ? `${t('Druckt')} ${progressPercent.value}%` : t('Druckt')
  }
  if (status.value?.printState === 'paused') return t('Pausiert')
  if (status.value?.displayMessage) return status.value.displayMessage
  return t('Bereit')
})
</script>

<template>
  <div
    class="touch-shell"
    :class="{ 'hide-cursor': touchConfig.hideCursor }"
    :style="activeThemeVars"
    @pointerdown.capture="markActivity"
    @keydown.capture="markActivity"
    @contextmenu.prevent
    @dragstart.prevent
  >
    <!-- 48px TOP BAR (ALWAYS ABOVE MODALS SO E-STOP IS NEVER BLOCKED!) -->
    <header class="touch-topbar">
      <div class="touch-topbar-left">
        <button
          type="button"
          class="touch-printer-pill"
          :class="{ interactive: !touchConfig.locked && printersList.length > 1 }"
          :disabled="touchConfig.locked || printersList.length <= 1"
          @click="printerPickerOpen = true"
        >
          <span class="touch-accent-dot" aria-hidden="true" />
          <strong>{{ printerName }}</strong>
          <ChevronDown v-if="!touchConfig.locked && printersList.length > 1" :size="14" />
        </button>

        <span class="touch-conn-badge" :class="online ? 'online' : 'offline'">
          <Wifi v-if="online" :size="14" />
          <WifiOff v-else :size="14" />
          <span>{{ topStatusText }}</span>
        </span>

        <span v-if="online && activeTab !== 'home' && activeTab !== 'heat'" class="touch-top-temps">
          <template v-if="activeToolObj?.temperature != null">
            <Flame :size="13" />{{ Math.round(activeToolObj.temperature) }}°
          </template>
          <template v-if="status?.bed?.temperature != null">
            · {{ Math.round(status.bed.temperature) }}°
          </template>
        </span>

        <div v-if="online && !status?.displayMessage && activeTab === 'home'" class="touch-top-badges">
          <span class="touch-top-chip" :class="{ ok: allHomed }">
            <Home :size="12" />{{ allHomed ? 'XYZ' : '—' }}
          </span>
          <span v-if="status?.capabilities?.qgl || status?.capabilities?.zTilt" class="touch-top-chip" :class="{ ok: status?.levelingApplied }">
            <Layers :size="12" />{{ status?.capabilities?.qgl ? 'QGL' : 'Z-Tilt' }}
          </span>
        </div>

        <button
          v-if="showSaveConfigPill"
          type="button"
          class="touch-save-pill"
          :class="{ confirming: confirmSaveConfig }"
          @click="handleSaveConfigPill"
        >
          <Save :size="14" />{{ confirmSaveConfig ? t('Speichern?') : 'SAVE' }}
        </button>
      </div>

      <span class="touch-top-clock">{{ topClock }}</span>

      <!-- ISOLATED E-STOP (always top z-index, physical dead-zone divider) -->
      <div class="touch-estop-zone">
        <button
          type="button"
          class="touch-estop-btn"
          :disabled="stopping"
          :aria-label="t('Not-Aus')"
          @click="send({ action: 'emergency_stop' })"
        >
          <OctagonX :size="18" />
          <span>{{ stopping ? '…' : t('Not-Aus') }}</span>
        </button>
      </div>
    </header>

    <!-- BODY: 76px LEFT RAIL + 724x432 ZERO-SCROLL STAGE -->
    <div class="touch-workspace">
      <nav class="touch-rail" :aria-label="t('Navigation')">
        <button
          type="button"
          class="touch-rail-btn"
          :class="{ active: activeTab === 'home' }"
          :aria-current="activeTab === 'home' ? 'page' : undefined"
          @click="activeTab = 'home'"
        >
          <Home :size="22" />
          <span>{{ isPrintActive ? `${progressPercent ?? 0}%` : t('Home') }}</span>
        </button>

        <button
          type="button"
          class="touch-rail-btn"
          :class="{ active: activeTab === 'heat' }"
          :aria-current="activeTab === 'heat' ? 'page' : undefined"
          @click="activeTab = 'heat'"
        >
          <Flame :size="22" />
          <span>{{ t('Heizen') }}</span>
        </button>

        <button
          type="button"
          class="touch-rail-btn"
          :class="{ active: activeTab === 'move' }"
          :aria-current="activeTab === 'move' ? 'page' : undefined"
          @click="activeTab = 'move'"
        >
          <Move :size="22" />
          <span>{{ t('Achsen') }}</span>
        </button>

        <button
          type="button"
          class="touch-rail-btn"
          :class="{ active: activeTab === 'print' }"
          :aria-current="activeTab === 'print' ? 'page' : undefined"
          @click="activeTab = 'print'"
        >
          <Printer :size="22" />
          <span>{{ t('Drucken') }}</span>
        </button>

        <button
          type="button"
          class="touch-rail-btn"
          :class="{ active: activeTab === 'more' }"
          :aria-current="activeTab === 'more' ? 'page' : undefined"
          @click="activeTab = 'more'"
        >
          <SlidersHorizontal :size="22" />
          <span>{{ t('Mehr') }}</span>
        </button>
      </nav>

      <main class="touch-stage">
        <!-- COLD BOOT / CONNECTING STATE (prevents misleading 1-Tool —°C flash!) -->
        <div v-if="!status && !online" class="touch-boot-state">
          <Loader2 v-if="connection === 'connecting'" :size="30" class="spinning" />
          <WifiOff v-else :size="30" />
          <strong>{{ connection === 'connecting' ? t('Verbinde mit {0} …', [printerName]) : t('{0} nicht erreichbar', [printerName]) }}</strong>
          <button type="button" class="touch-btn touch-btn-surface" @click="refresh">
            <RotateCw :size="16" />{{ t('Erneut prüfen') }}
          </button>
        </div>

        <template v-else>
          <!-- ACTIVE JOB PROGRESS STRIP -->
          <div v-if="activeJob" class="touch-job-strip" role="status">
            <Loader2 :size="16" class="spinning" />
            <strong>{{ t(activeJob.label) }}</strong>
            <span v-if="activeJob.stepTotal > 1 && activeJob.step">
              {{ activeJob.stepIndex }}/{{ activeJob.stepTotal }} · {{ t(activeJob.step) }}
            </span>
            <span class="touch-job-time">{{ activeJobElapsed }}</span>
          </div>

          <!-- SAFETY BANNER: TOOLCHANGER TOOL-DROP RECOVERY -->
          <div v-if="showToolchangerError" class="touch-safety-bar danger" role="alert">
            <AlertTriangle :size="18" />
            <span>{{ t('Toolchanger-Fehler · Werkzeug prüfen') }}</span>
            <button
              type="button"
              class="touch-btn touch-btn-sm"
              :class="confirmTcRecover ? 'touch-btn-amber' : 'touch-btn-surface'"
              :disabled="!!tcRecoverReason"
              @click="handleTcRecover"
            >
              <RotateCw :size="15" />{{ confirmTcRecover ? t('Jetzt initialisieren?') : t('Wiederherstellen') }}
            </button>
          </div>

          <!-- SAFETY BANNER: TOOLCHANGER UNINITIALIZED / DETECTION MISMATCH / CONFLICT -->
          <div v-else-if="showToolchangerWarning" class="touch-safety-bar amber" role="alert">
            <AlertTriangle :size="18" />
            <span>
              {{
                status?.detectionConflict
                  ? t('Mehrere Werkzeuge erkannt — Kontakte prüfen')
                  : status?.detectionMismatch
                    ? t('Werkzeugerkennung abweichend')
                    : t('Toolchanger nicht initialisiert')
              }}
            </span>
            <button
              v-if="!status?.detectionConflict"
              type="button"
              class="touch-btn touch-btn-sm"
              :class="confirmTcInit ? 'touch-btn-amber' : 'touch-btn-surface'"
              :disabled="!!tcInitReason"
              @click="handleTcInit"
            >
              <RotateCw :size="15" />{{ confirmTcInit ? t('Jetzt initialisieren?') : t('Initialisieren') }}
            </button>
          </div>

          <!-- STAGE VIEWS -->
          <TouchHome
            v-if="activeTab === 'home'"
            :status="status"
            :online="online"
            :pending="pending"
            :send="send"
            :presets="presets"
            :printer-id="scopedPrinterId"
            :can-write="canWrite"
            @open-numpad="openNumpad"
            @navigate="navigateTab"
            @command="send"
            @toast="showLocalToast"
          />

          <TouchHeat
            v-else-if="activeTab === 'heat'"
            :status="status"
            :online="online"
            :pending="pending"
            :send="send"
            :presets="presets"
            @open-numpad="openNumpad"
          />

          <TouchMove
            v-else-if="activeTab === 'move'"
            :status="status"
            :online="online"
            :pending="pending"
            :send="send"
            :initial-mode="moveInitialMode"
            @open-numpad="openNumpad"
            @mode-change="m => (moveInitialMode = m)"
          />

          <TouchPrint
            v-else-if="activeTab === 'print'"
            :status="status"
            :online="online"
            :pending="pending"
            :send="send"
            :printer-id="scopedPrinterId"
            @started="activeTab = 'home'"
          />

          <TouchMore
            v-else
            :status="status"
            :online="online"
            :pending="pending"
            :send="send"
            :printer-id="scopedPrinterId"
            :locked="touchConfig.locked"
            :can-write="canWrite"
            :backlight="backlightState"
            :display-brightness="effectiveBrightness"
            :brightness-mode="brightnessMode"
            :sleep-backlight-off="sleepBacklightOff"
            :night-dim="nightDim"
            @sleep="triggerSleep"
            @exit-desktop="exitToDesktop"
            @refresh="refresh"
            @toast="showLocalToast"
            @open-numpad="openNumpad"
            @set-brightness="setDisplayBrightness"
            @set-brightness-mode="setBrightnessMode"
            @toggle-sleep-backlight-off="toggleSleepBacklightOff"
            @toggle-night-dim="toggleNightDim"
          />
        </template>
      </main>
    </div>

    <!-- TOP-CENTER FLOATING TOAST (never covers bottom action buttons!) -->
    <button
      v-if="activeToast && !activeJob && !status?.control?.job?.uncertain"
      type="button"
      class="touch-toast"
      :class="{ failed: !activeToast.ok }"
      role="status"
      @click="dismissToast"
    >
      <AlertTriangle v-if="!activeToast.ok" :size="16" />
      <Check v-else :size="16" />
      <span>{{ t(activeToast.message) }}</span>
      <X :size="14" />
    </button>

    <!-- KLIPPER SHUTDOWN / ERROR RECOVERY MODAL (below 48px topbar so E-Stop stays accessible!) -->
    <div v-if="klipperNeedsRecovery" class="touch-overlay" role="alertdialog" aria-modal="true">
      <div class="touch-sheet touch-recovery-sheet">
        <div class="touch-sheet-head">
          <h2><AlertTriangle :size="20" />{{ t('Klipper ist nicht bereit') }} ({{ status.klipperState }})</h2>
        </div>
        <p class="touch-recovery-msg">
          {{ status.klipperMessage || t('Klipper wurde angehalten und kann hier direkt neu gestartet werden.') }}
        </p>
        <div v-if="recoveryPowerDevices.length" class="touch-recovery-power">
          <button
            v-for="dev in recoveryPowerDevices"
            :key="dev.device"
            type="button"
            class="touch-btn touch-btn-sm"
            :class="confirmRestart === `pwr:${dev.device}` ? 'touch-btn-amber' : dev.status === 'on' ? 'touch-btn-ok' : 'touch-btn-surface'"
            :disabled="!canWrite || restarting"
            @click="toggleRecoveryPower(dev)"
          >
            <Power :size="14" />
            {{
              confirmRestart === `pwr:${dev.device}`
                ? dev.status === 'on'
                  ? t('{0} ausschalten?', [dev.device])
                  : t('{0} einschalten?', [dev.device])
                : `${dev.device} · ${dev.status === 'on' ? t('An') : t('Aus')}`
            }}
          </button>
        </div>
        <div class="touch-confirm-actions">
          <button
            type="button"
            class="touch-btn touch-btn-lg"
            :class="confirmRestart === 'klipper_restart' ? 'touch-btn-amber' : 'touch-btn-surface'"
            :disabled="!canWrite || restarting"
            @click="triggerRestart('klipper_restart')"
          >
            <RotateCw :size="18" />{{ confirmRestart === 'klipper_restart' ? t('Klipper jetzt neu starten?') : t('Klipper neu starten') }}
          </button>
          <button
            type="button"
            class="touch-btn touch-btn-lg"
            :class="confirmRestart === 'firmware_restart' ? 'touch-btn-amber' : 'touch-btn-accent'"
            :disabled="!canWrite || restarting"
            @click="triggerRestart('firmware_restart')"
          >
            <Power :size="18" />{{ confirmRestart === 'firmware_restart' ? t('Firmware jetzt neu starten?') : t('Firmware-Neustart') }}
          </button>
        </div>
      </div>
    </div>

    <!-- UNCERTAIN JOB LOCK MODAL -->
    <div v-else-if="status?.control?.job?.uncertain" class="touch-overlay" role="alertdialog" aria-modal="true">
      <div class="touch-sheet touch-recovery-sheet">
        <div class="touch-sheet-head">
          <h2><AlertTriangle :size="20" />{{ t('Das Ergebnis des letzten Befehls ist unklar.') }}</h2>
        </div>
        <label class="touch-check-row">
          <input v-model="recoveryChecked" type="checkbox" />
          <span>{{ t('Ich habe am Drucker geprüft, dass keine Aktion mehr läuft.') }}</span>
        </label>
        <div class="touch-confirm-actions">
          <button
            type="button"
            class="touch-btn touch-btn-lg touch-btn-accent"
            :disabled="!recoveryChecked || pending || !online"
            @click="acknowledgeUncertain"
          >
            {{ t('Bediensperre aufheben') }}
          </button>
        </div>
      </div>
    </div>

    <!-- PRINTER SWITCHER SHEET (when !lock) -->
    <div
      v-if="printerPickerOpen && !touchConfig.locked"
      class="touch-overlay"
      role="dialog"
      aria-modal="true"
      :aria-label="t('Drucker wechseln')"
      @click.self="printerPickerOpen = false"
    >
      <div class="touch-sheet">
        <div class="touch-sheet-head">
          <h2>{{ t('Drucker wechseln') }}</h2>
          <button type="button" class="touch-btn touch-btn-ghost touch-btn-icon" :aria-label="t('Schließen')" @click="printerPickerOpen = false">
            <X :size="20" />
          </button>
        </div>
        <div class="touch-printer-list">
          <button
            v-for="p in printersList"
            :key="p.id"
            type="button"
            class="touch-btn touch-printer-choice"
            :class="currentPrinterProfile?.id === p.id ? 'touch-btn-accent' : 'touch-btn-surface'"
            @click="selectLocalPrinter(p)"
          >
            <span class="touch-accent-dot" :style="{ background: printerDotColor(p) }" aria-hidden="true" />
            <strong>{{ p.name || p.id }}</strong>
            <small>{{ p.url }}</small>
          </button>
        </div>
      </div>
    </div>

    <!-- SHARED NUMERIC KEYPAD -->
    <TouchNumpad
      :open="numpad.open"
      :title="numpad.title"
      :unit="numpad.unit"
      :initial-value="numpad.initialValue"
      :min="numpad.min"
      :max="numpad.max"
      :allow-decimal="numpad.allowDecimal"
      :confirm-presets="numpad.confirmPresets"
      :presets="numpad.presets"
      @close="closeNumpad"
      @confirm="confirmNumpad"
    />

    <!-- IN-SHELL KLIPPER ACTION:PROMPT_* DIALOG (inline=true -> NEVER covers 48px E-Stop topbar!) -->
    <PromptDialog
      v-if="!klipperNeedsRecovery"
      inline
      :prompt="activePrompt"
      :busy="pending"
      @action="gcode => send({ action: 'prompt_action', gcode })"
      @dismiss="send({ action: 'prompt_action', dismiss: true })"
    />

    <!-- FULL-VIEWPORT SOFTWARE DIMMING SCRIM (universal across all DSI/HDMI displays, never blocks touch) -->
    <div
      v-if="dimScrimOpacity > 0"
      class="touch-dim-scrim"
      :style="{ opacity: dimScrimOpacity }"
      aria-hidden="true"
    />

    <!-- SCREENSAVER (mounted ONLY while sleeping -> zero background timers when awake!) -->
    <TouchScreensaver
      v-if="sleeping"
      :printer-name="printerName"
      :status="status"
      :online="online"
      @wake="wakeFromScreensaver(true)"
    />
    <div
      v-if="wakeShieldActive"
      class="touch-wake-shield"
      aria-hidden="true"
      @pointerdown.prevent.stop
      @click.prevent.stop
    />
  </div>
</template>
