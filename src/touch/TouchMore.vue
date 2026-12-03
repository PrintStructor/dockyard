<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  Terminal,
  Fan,
  Sun,
  Power,
  RotateCw,
  Moon,
  Monitor,
  Globe,
  Save,
  ChevronLeft,
  ChevronRight,
  SlidersHorizontal,
  Crosshair,
  Play,
  X,
  Cpu,
  Clock,
} from '@lucide/vue'
import { t, language, setLanguage } from '../i18n.mjs'
import { ledProfiles } from '../aux-action-state.mjs'
import { withPrinterParam } from './touch-config.mjs'
import TouchCalibrate from './TouchCalibrate.vue'

const props = defineProps({
  status: Object,
  online: Boolean,
  pending: Boolean,
  send: Function,
  printerId: { type: String, default: '' },
  locked: { type: Boolean, default: false },
  canWrite: { type: Boolean, default: true },
  backlight: { type: Object, default: null },
  displayBrightness: { type: Number, default: 100 },
  brightnessMode: { type: String, default: 'soft' },
  sleepBacklightOff: { type: Boolean, default: false },
  nightDim: { type: Boolean, default: false },
})

const emit = defineEmits([
  'sleep',
  'exit-desktop',
  'refresh',
  'toast',
  'open-numpad',
  'set-brightness',
  'set-brightness-mode',
  'toggle-sleep-backlight-off',
  'toggle-night-dim',
])

const subtab = ref('macros') // 'macros' | 'devices' | 'calibrate' | 'system'
const macroPage = ref(0)
const MACRO_PAGE_SIZE = 8

const busy = computed(() => props.pending || Boolean(props.status?.control?.job))
const enabled = computed(() => props.online && props.status?.klipperState === 'ready' && !busy.value)
const readyOnly = computed(() => props.online && props.status?.klipperState === 'ready')
const isPrinting = computed(() => props.status?.printState === 'printing')
const macroEnabled = computed(
  () =>
    enabled.value &&
    !isPrinting.value &&
    props.status?.idleState !== 'Printing' &&
    !props.status?.loadWatchActive &&
    !props.status?.detectionConflict &&
    !props.status?.detectionMismatch &&
    props.status?.toolchangerState !== 'error',
)

const macros = computed(() => props.status?.publicMacros ?? [])
const totalMacroPages = computed(() => Math.max(1, Math.ceil(macros.value.length / MACRO_PAGE_SIZE)))
const pagedMacros = computed(() => {
  const start = macroPage.value * MACRO_PAGE_SIZE
  return macros.value.slice(start, start + MACRO_PAGE_SIZE)
})

// Auto-jump to Kalibrieren when manual_probe or bed_screws wizard is active!
watch(
  [() => props.status?.manualProbe?.isActive, () => props.status?.bedScrews?.isActive],
  ([probeActive, screwsActive]) => {
    if (probeActive || screwsActive) subtab.value = 'calibrate'
  },
  { immediate: true },
)

// Join capabilities.fans with live status.fans (exact parity with Desktop FanControl.vue — fixes blank labels & dummy fan3)
const controllableFans = computed(() => {
  const defs = props.status?.capabilities?.fans ?? []
  const liveByName = new Map((props.status?.fans ?? []).map(f => [f.name, f]))
  if (defs.length > 0) {
    return defs.map(def => {
      const live = liveByName.get(def.name)
      return {
        name: def.name,
        label: def.label || def.name,
        kind: def.kind || 'fan_generic',
        percent: live?.percent ?? null,
      }
    })
  }
  return (props.status?.fans ?? []).filter(f => f.controllable !== false && f.name !== 'fan3')
})

const neopixels = computed(() => props.status?.neopixels ?? [])
const outputPins = computed(() => props.status?.outputPins ?? [])
const installedLedProfiles = computed(() => {
  const installed = props.status?.capabilities?.ledProfiles ?? []
  return ledProfiles.filter(p => installed.includes(p.id))
})

const FAN_STEPS = [0, 25, 50, 75, 100]
const BRIGHTNESS_STEPS = [15, 40, 70, 100]

function setFan(fan, percent) {
  if (!readyOnly.value) return
  props.send({ action: 'fan', fan: fan.name, percent })
}

function quickLed(neo, kind) {
  if (!readyOnly.value) return
  if (kind === 'off') {
    props.send({ action: 'set_led', led: neo.name, red: 0, green: 0, blue: 0, ...(neo.hasWhite ? { white: 0 } : {}) })
  } else if (kind === 'white') {
    props.send({
      action: 'set_led',
      led: neo.name,
      red: neo.hasWhite ? 0 : 1,
      green: neo.hasWhite ? 0 : 1,
      blue: neo.hasWhite ? 0 : 1,
      ...(neo.hasWhite ? { white: 1 } : {}),
    })
  } else {
    props.send({
      action: 'set_led',
      led: neo.name,
      red: 1,
      green: 0.72,
      blue: 0.35,
      ...(neo.hasWhite ? { white: 0.4 } : {}),
    })
  }
}

// Macro parameter sheet (prevents blindly firing parameterized macros with 0 args!)
const activeParamMacro = ref(null)
const macroParamValues = ref({})

function openOrRunMacro(m) {
  if (!macroEnabled.value) return
  if (Array.isArray(m.params) && m.params.length > 0) {
    activeParamMacro.value = m
    macroParamValues.value = Object.fromEntries(m.params.map(p => [p.name, p.defaultValue ?? '']))
    return
  }
  requestOrRun(`macro:${m.name}`, () => props.send({ action: 'macro', name: m.name }))
}

function isNumericDefault(val) {
  return val !== '' && Number.isFinite(Number(val))
}

function editMacroParamNumpad(param) {
  const cur = macroParamValues.value[param.name]
  const num = Number.isFinite(Number(cur)) && cur !== '' ? Number(cur) : 0
  emit('open-numpad', {
    title: `${activeParamMacro.value?.name ?? ''} · ${param.name}`,
    unit: '',
    initialValue: num,
    min: -500,
    max: 1000,
    allowDecimal: true,
    onConfirm: val => {
      macroParamValues.value = { ...macroParamValues.value, [param.name]: String(val) }
    },
  })
}

async function runParamMacro() {
  const m = activeParamMacro.value
  if (!m || !macroEnabled.value) return
  const params = {}
  for (const [k, v] of Object.entries(macroParamValues.value)) {
    const trimmed = String(v ?? '').trim()
    if (trimmed !== '') params[k] = trimmed
  }
  activeParamMacro.value = null
  await props.send({ action: 'macro', name: m.name, params })
}

// System power devices & restart actions (strict 2-step confirm)
const powerDevices = ref([])
const confirmAction = ref('')
const systemBusy = ref(false)
let confirmTimer = null
let powerAbort = null

function resetConfirm() {
  confirmAction.value = ''
  clearTimeout(confirmTimer)
  confirmTimer = null
}

onBeforeUnmount(() => {
  resetConfirm()
  powerAbort?.abort()
})

function requestOrRun(key, runner) {
  if (confirmAction.value !== key) {
    confirmAction.value = key
    clearTimeout(confirmTimer)
    confirmTimer = setTimeout(resetConfirm, 5000)
    return
  }
  resetConfirm()
  runner()
}

function togglePinConfirmed(pin) {
  if (!readyOnly.value) return
  const next = (pin.value ?? 0) > 0 ? 0 : (pin.scale > 0 ? pin.scale : 1)
  requestOrRun(`pin:${pin.name}`, () => props.send({ action: 'output_pin', pin: pin.name, value: next }))
}

async function loadPowerDevices() {
  powerAbort?.abort()
  powerAbort = new AbortController()
  const targetPrinter = props.printerId
  try {
    const res = await fetch(withPrinterParam('/api/system/power', targetPrinter), {
      signal: powerAbort.signal,
    })
    if (!res.ok) return
    const data = await res.json().catch(() => null)
    if (props.printerId !== targetPrinter) return
    powerDevices.value = data?.available && Array.isArray(data.devices) ? data.devices : []
  } catch (err) {
    if (err?.name !== 'AbortError') powerDevices.value = []
  }
}

async function postSystem(url, body) {
  if (!props.canWrite || systemBusy.value) return
  systemBusy.value = true
  try {
    const headers = { 'Content-Type': 'application/json', 'X-Cockpit-Request': '1' }
    if (props.printerId) headers['X-Dockyard-Printer'] = props.printerId
    const res = await fetch(withPrinterParam(url, props.printerId), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || 'Aktion fehlgeschlagen.')
    emit('toast', { ok: true, message: data.message || 'Ausgeführt.' })
    emit('refresh')
    if (url.includes('/power')) loadPowerDevices()
  } catch (err) {
    emit('toast', { ok: false, message: err.message || 'Aktion fehlgeschlagen.' })
  } finally {
    systemBusy.value = false
  }
}

watch(
  [subtab, () => props.printerId],
  ([next, pid], [, prevPid]) => {
    resetConfirm()
    if (pid !== prevPid) {
      macroPage.value = 0
      activeParamMacro.value = null
    }
    if (next === 'system') loadPowerDevices()
  },
)

onMounted(() => {
  if (subtab.value === 'system') loadPowerDevices()
})

const canSaveConfig = computed(
  () =>
    props.online &&
    props.status?.klipperState === 'ready' &&
    props.status?.saveConfigPending === true &&
    !['printing', 'paused'].includes(props.status?.printState) &&
    !busy.value,
)

const hostTempPills = computed(() => {
  const pills = []
  if (props.status?.raspberryPi != null) pills.push({ label: 'Pi', temp: Math.round(props.status.raspberryPi) })
  if (props.status?.octopus != null) pills.push({ label: 'MCU', temp: Math.round(props.status.octopus) })
  if (!pills.length) {
    for (const s of (props.status?.sensors ?? []).slice(0, 3)) {
      if (s.temperature != null) pills.push({ label: t(s.label), temp: Math.round(s.temperature) })
    }
  }
  return pills
})
</script>

<template>
  <section class="touch-more-view" :aria-label="t('Mehr')">
    <div class="touch-subnav">
      <button type="button" class="touch-subtab" :aria-pressed="subtab === 'macros'" @click="subtab = 'macros'">
        <Terminal :size="15" />{{ t('Makros') }}
      </button>
      <button type="button" class="touch-subtab" :aria-pressed="subtab === 'devices'" @click="subtab = 'devices'">
        <Fan :size="15" />{{ t('Lüfter & Licht') }}
      </button>
      <button type="button" class="touch-subtab" :aria-pressed="subtab === 'calibrate'" @click="subtab = 'calibrate'">
        <Crosshair :size="15" />{{ t('Kalibrieren') }}
      </button>
      <button type="button" class="touch-subtab" :aria-pressed="subtab === 'system'" @click="subtab = 'system'">
        <SlidersHorizontal :size="15" />{{ t('System') }}
      </button>

      <div v-if="subtab === 'macros' && totalMacroPages > 1" class="touch-pager">
        <button
          type="button"
          class="touch-btn touch-btn-surface touch-btn-icon"
          :disabled="macroPage <= 0"
          :aria-label="t('Zurück')"
          @click="macroPage = Math.max(0, macroPage - 1)"
        >
          <ChevronLeft :size="18" />
        </button>
        <span class="touch-page-label">{{ macroPage + 1 }} / {{ totalMacroPages }}</span>
        <button
          type="button"
          class="touch-btn touch-btn-surface touch-btn-icon"
          :disabled="macroPage >= totalMacroPages - 1"
          :aria-label="t('Weiter')"
          @click="macroPage = Math.min(totalMacroPages - 1, macroPage + 1)"
        >
          <ChevronRight :size="18" />
        </button>
      </div>
    </div>

    <!-- SUBTAB 1: MACROS -->
    <div v-if="subtab === 'macros'" class="touch-macro-grid">
      <template v-if="pagedMacros.length">
        <button
          v-for="m in pagedMacros"
          :key="m.name"
          type="button"
          class="touch-btn touch-macro-tile"
          :class="confirmAction === `macro:${m.name}` ? 'touch-btn-amber' : 'touch-btn-surface'"
          :disabled="!macroEnabled"
          @click="openOrRunMacro(m)"
        >
          <strong>{{ confirmAction === `macro:${m.name}` ? t('Ausführen?') : m.name }}</strong>
          <small v-if="m.params?.length">{{ m.params.map(p => p.name).slice(0, 3).join(', ') }}</small>
          <small v-else-if="m.description">{{ m.description }}</small>
        </button>
      </template>
      <div v-else class="touch-empty-state">
        <Terminal :size="26" />
        <p>{{ t('Keine öffentlichen Makros konfiguriert.') }}</p>
      </div>
    </div>

    <!-- SUBTAB 2: FANS, LEDs & PINS (scrollable — never clips Neopixels or Output Pins!) -->
    <div v-else-if="subtab === 'devices'" class="touch-devices-grid">
      <div v-for="fan in controllableFans" :key="fan.name" class="touch-device-row">
        <div class="touch-device-head">
          <strong><Fan :size="15" />{{ t(fan.label) }}</strong>
          <span>{{ fan.percent != null ? `${fan.percent} %` : '—' }}</span>
        </div>
        <div class="touch-chip-row">
          <button
            v-for="pct in FAN_STEPS"
            :key="pct"
            type="button"
            class="touch-chip"
            :aria-pressed="fan.percent != null && Math.abs(fan.percent - pct) <= 3"
            :disabled="!readyOnly"
            @click="setFan(fan, pct)"
          >
            {{ pct === 0 ? t('Aus') : `${pct}%` }}
          </button>
        </div>
      </div>

      <div v-if="installedLedProfiles.length" class="touch-device-row">
        <div class="touch-device-head">
          <strong><Sun :size="15" />{{ t('LED-Profile') }}</strong>
        </div>
        <div class="touch-chip-row wrap">
          <button
            v-for="prof in installedLedProfiles"
            :key="prof.id"
            type="button"
            class="touch-chip"
            :disabled="!readyOnly"
            @click="send({ action: 'led', profile: prof.id })"
          >
            {{ t(prof.label) }}
          </button>
        </div>
      </div>

      <div v-for="neo in neopixels" :key="neo.id" class="touch-device-row">
        <div class="touch-device-head">
          <strong><Sun :size="15" />{{ t(neo.label) }}</strong>
        </div>
        <div class="touch-chip-row">
          <button type="button" class="touch-chip" :disabled="!readyOnly" @click="quickLed(neo, 'white')">{{ t('Weiß') }}</button>
          <button type="button" class="touch-chip" :disabled="!readyOnly" @click="quickLed(neo, 'warm')">{{ t('Warm') }}</button>
          <button type="button" class="touch-chip" :disabled="!readyOnly" @click="quickLed(neo, 'off')">{{ t('Aus') }}</button>
        </div>
      </div>

      <div v-if="outputPins.length" class="touch-device-row">
        <div class="touch-device-head">
          <strong><Power :size="15" />{{ t('Ausgänge') }}</strong>
        </div>
        <div class="touch-chip-row wrap">
          <button
            v-for="pin in outputPins"
            :key="pin.id"
            type="button"
            class="touch-chip"
            :class="{ confirming: confirmAction === `pin:${pin.name}` }"
            :aria-pressed="online && (pin.value ?? 0) > 0"
            :disabled="!readyOnly"
            @click="togglePinConfirmed(pin)"
          >
            {{
              confirmAction === `pin:${pin.name}`
                ? t('{0} schalten?', [t(pin.label)])
                : `${t(pin.label)} · ${(pin.value ?? 0) > 0 ? t('An') : t('Aus')}`
            }}
          </button>
        </div>
      </div>

      <div
        v-if="!controllableFans.length && !installedLedProfiles.length && !neopixels.length && !outputPins.length"
        class="touch-empty-state"
      >
        <Fan :size="26" />
        <p>{{ t('Keine Lüfter oder LEDs konfiguriert.') }}</p>
      </div>
    </div>

    <!-- SUBTAB 3: ON-SCREEN CALIBRATION WIZARDS -->
    <TouchCalibrate
      v-else-if="subtab === 'calibrate'"
      :status="status"
      :online="online"
      :pending="pending"
      :send="send"
      :printer-id="printerId"
      @toast="emit('toast', $event)"
    />

    <!-- SUBTAB 4: SYSTEM, BACKLIGHT, POWER & DISPLAY -->
    <div v-else class="touch-system-scroll">
      <div class="touch-system-top-strip">
        <div class="touch-backlight-row">
          <span class="touch-field-lbl"><Sun :size="13" />{{ t('Helligkeit') }}</span>
          <div class="touch-chip-row touch-brightness-chips">
            <button
              v-for="lvl in BRIGHTNESS_STEPS"
              :key="lvl"
              type="button"
              class="touch-chip"
              :aria-pressed="Math.abs(displayBrightness - lvl) <= 8"
              @click="emit('set-brightness', lvl)"
            >
              {{ lvl }}%
            </button>
          </div>
          <div
            v-if="backlight?.available && backlight?.writable && (backlight?.max ?? 0) > 1"
            class="touch-dim-mode-group"
            role="group"
            :aria-label="t('Dimm-Modus')"
          >
            <button
              type="button"
              class="touch-chip touch-dim-mode-btn"
              :aria-pressed="brightnessMode !== 'hw'"
              @click="emit('set-brightness-mode', 'soft')"
            >
              Soft
            </button>
            <button
              type="button"
              class="touch-chip touch-dim-mode-btn"
              :aria-pressed="brightnessMode === 'hw'"
              @click="emit('set-brightness-mode', 'hw')"
            >
              PWM
            </button>
          </div>
        </div>
        <div v-if="hostTempPills.length" class="touch-host-pills">
          <span v-for="hp in hostTempPills" :key="hp.label" class="touch-pill muted">
            <Cpu :size="12" />{{ hp.label }} {{ hp.temp }}°C
          </span>
        </div>
      </div>

      <div class="touch-system-grid">
        <button
          v-if="canSaveConfig"
          type="button"
          class="touch-btn touch-btn-lg"
          :class="confirmAction === 'save_config' ? 'touch-btn-amber' : 'touch-btn-accent'"
          @click="requestOrRun('save_config', () => send({ action: 'save_config' }))"
        >
          <Save :size="18" />{{ confirmAction === 'save_config' ? t('Jetzt speichern?') : 'SAVE_CONFIG' }}
        </button>

        <button
          type="button"
          class="touch-btn touch-btn-lg"
          :class="confirmAction === 'klipper_restart' ? 'touch-btn-amber' : 'touch-btn-surface'"
          :disabled="!canWrite || systemBusy"
          @click="requestOrRun('klipper_restart', () => postSystem('/api/system/service/restart', { target: 'klipper_restart' }))"
        >
          <RotateCw :size="18" />{{ confirmAction === 'klipper_restart' ? t('Klipper neu starten?') : t('Klipper neu starten') }}
        </button>

        <button
          type="button"
          class="touch-btn touch-btn-lg"
          :class="confirmAction === 'firmware_restart' ? 'touch-btn-amber' : 'touch-btn-surface'"
          :disabled="!canWrite || systemBusy"
          @click="requestOrRun('firmware_restart', () => postSystem('/api/system/service/restart', { target: 'firmware_restart' }))"
        >
          <Power :size="18" />{{ confirmAction === 'firmware_restart' ? t('Firmware neu starten?') : t('Firmware-Neustart') }}
        </button>

        <button
          type="button"
          class="touch-btn touch-btn-lg"
          :class="confirmAction === 'host_reboot' ? 'touch-btn-danger' : 'touch-btn-surface'"
          :disabled="!canWrite || systemBusy"
          @click="requestOrRun('host_reboot', () => postSystem('/api/system/host/reboot', {}))"
        >
          <RotateCw :size="18" />{{ confirmAction === 'host_reboot' ? t('Host wirklich neu starten?') : t('Host neu starten') }}
        </button>

        <button
          type="button"
          class="touch-btn touch-btn-lg"
          :class="confirmAction === 'host_shutdown' ? 'touch-btn-danger' : 'touch-btn-surface'"
          :disabled="!canWrite || systemBusy"
          @click="requestOrRun('host_shutdown', () => postSystem('/api/system/host/shutdown', {}))"
        >
          <Power :size="18" />{{ confirmAction === 'host_shutdown' ? t('Host wirklich herunterfahren?') : t('Host herunterfahren') }}
        </button>

        <button
          v-for="dev in powerDevices"
          :key="dev.device"
          type="button"
          class="touch-btn touch-btn-lg"
          :class="
            confirmAction === `power:${dev.device}`
              ? 'touch-btn-amber'
              : dev.status === 'on'
                ? 'touch-btn-ok'
                : 'touch-btn-surface'
          "
          :disabled="!canWrite || systemBusy || (dev.lockedWhilePrinting && isPrinting)"
          @click="
            requestOrRun(`power:${dev.device}`, () =>
              postSystem('/api/system/power', { device: dev.device, action: dev.status === 'on' ? 'off' : 'on' }),
            )
          "
        >
          <Power :size="18" />
          {{
            confirmAction === `power:${dev.device}`
              ? dev.status === 'on'
                ? t('{0} ausschalten?', [dev.device])
                : t('{0} einschalten?', [dev.device])
              : `${dev.device} · ${dev.status === 'on' ? t('An') : t('Aus')}`
          }}
        </button>

        <button
          type="button"
          class="touch-btn touch-btn-lg"
          :class="nightDim ? 'touch-btn-accent' : 'touch-btn-surface'"
          @click="emit('toggle-night-dim')"
        >
          <Moon :size="18" />{{ nightDim ? t('Nacht-Dim: An') : t('Nacht-Dim') }}
        </button>

        <button type="button" class="touch-btn touch-btn-lg touch-btn-surface" @click="emit('sleep')">
          <Moon :size="18" />{{ t('Standby') }}
        </button>

        <button
          v-if="backlight?.available && backlight?.writable"
          type="button"
          class="touch-btn touch-btn-lg"
          :class="sleepBacklightOff ? 'touch-btn-amber' : 'touch-btn-surface'"
          @click="emit('toggle-sleep-backlight-off')"
        >
          <Clock v-if="!sleepBacklightOff" :size="18" />
          <Power v-else :size="18" />
          {{ sleepBacklightOff ? t('Standby: Aus') : t('Standby: Uhr') }}
        </button>

        <button
          type="button"
          class="touch-btn touch-btn-lg touch-btn-surface"
          @click="setLanguage(language === 'de' ? 'en' : 'de')"
        >
          <Globe :size="18" />{{ language === 'de' ? 'DE → EN' : 'EN → DE' }}
        </button>

        <button
          v-if="!locked"
          type="button"
          class="touch-btn touch-btn-lg touch-btn-surface"
          @click="emit('exit-desktop')"
        >
          <Monitor :size="18" />{{ t('Desktop-Ansicht') }}
        </button>
      </div>
    </div>

    <!-- MACRO PARAMETER SHEET -->
    <div
      v-if="activeParamMacro"
      class="touch-overlay"
      role="dialog"
      aria-modal="true"
      :aria-label="activeParamMacro.name"
      @click.self="activeParamMacro = null"
    >
      <div class="touch-sheet touch-param-sheet">
        <div class="touch-sheet-head">
          <div>
            <h2>{{ activeParamMacro.name }}</h2>
            <p v-if="activeParamMacro.description">{{ activeParamMacro.description }}</p>
          </div>
          <button type="button" class="touch-btn touch-btn-ghost touch-btn-icon" :aria-label="t('Schließen')" @click="activeParamMacro = null">
            <X :size="20" />
          </button>
        </div>

        <div class="touch-param-list">
          <div v-for="param in activeParamMacro.params" :key="param.name" class="touch-param-row">
            <label :for="`t-mp-${param.name}`">{{ param.name }}</label>
            <input
              :id="`t-mp-${param.name}`"
              v-model="macroParamValues[param.name]"
              type="text"
              class="touch-param-input"
              :placeholder="param.defaultValue || '—'"
            />
            <button
              type="button"
              class="touch-btn touch-btn-surface touch-btn-sm"
              @click="editMacroParamNumpad(param)"
            >
              123
            </button>
          </div>
        </div>

        <div class="touch-confirm-actions">
          <button type="button" class="touch-btn touch-btn-lg touch-btn-ghost" @click="activeParamMacro = null">
            <X :size="18" />{{ t('Abbrechen') }}
          </button>
          <button
            type="button"
            class="touch-btn touch-btn-lg touch-btn-accent"
            :disabled="!macroEnabled"
            @click="runParamMacro"
          >
            <Play :size="18" />{{ t('Ausführen') }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>
