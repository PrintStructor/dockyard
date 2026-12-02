<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import {
  Crosshair,
  SlidersHorizontal,
  Check,
  X,
  ArrowUp,
  ArrowDown,
  Save,
  RefreshCw,
  Wrench,
  Layers,
} from '@lucide/vue'
import { t, locale } from '../i18n.mjs'
import { withPrinterParam } from './touch-config.mjs'

const props = defineProps({
  status: Object,
  online: Boolean,
  pending: Boolean,
  send: Function,
  printerId: { type: String, default: '' },
})

const emit = defineEmits(['toast'])

const busy = computed(() => props.pending || Boolean(props.status?.control?.job))
const enabled = computed(() => props.online && props.status?.klipperState === 'ready' && !busy.value)
const moving = computed(
  () =>
    ['printing', 'paused'].includes(props.status?.printState) ||
    props.status?.idleState === 'Printing' ||
    props.status?.loadWatchActive,
)
const allHomed = computed(() => ['x', 'y', 'z'].every(a => props.status?.homedAxes?.includes(a)))
const canStartMotionCal = computed(
  () =>
    enabled.value &&
    !moving.value &&
    allHomed.value &&
    !props.status?.detectionMismatch &&
    !props.status?.detectionConflict &&
    props.status?.toolchangerState !== 'error',
)

const caps = computed(() => props.status?.capabilities ?? {})
const manualProbe = computed(() => props.status?.manualProbe ?? null)
const bedScrews = computed(() => props.status?.bedScrews ?? null)

const MANUAL_PROBE_STEPS = [-0.1, -0.025, -0.01, 0.01, 0.025, 0.1]

const confirmKey = ref('')
let confirmTimer = null
function resetConfirm() {
  confirmKey.value = ''
  clearTimeout(confirmTimer)
  confirmTimer = null
}
function runConfirmed(key, payload) {
  if (confirmKey.value !== key) {
    confirmKey.value = key
    clearTimeout(confirmTimer)
    confirmTimer = setTimeout(resetConfirm, 5000)
    return
  }
  resetConfirm()
  props.send(payload)
}

// Live endstops query
const endstops = ref([])
const loadingEndstops = ref(false)
let endstopsAbort = null

async function queryEndstops() {
  if (!props.online || loadingEndstops.value) return
  endstopsAbort?.abort()
  endstopsAbort = new AbortController()
  loadingEndstops.value = true
  try {
    const res = await fetch(withPrinterParam('/api/system/endstops', props.printerId), {
      signal: endstopsAbort.signal,
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || 'Endschalter nicht erreichbar.')
    endstops.value = Array.isArray(data.endstops) ? data.endstops : []
  } catch (err) {
    if (err?.name !== 'AbortError') {
      emit('toast', { ok: false, message: err.message || 'Endschalter nicht erreichbar.' })
    }
  } finally {
    loadingEndstops.value = false
  }
}

const fmtZ = val =>
  Number.isFinite(val)
    ? val.toLocaleString(locale.value, { minimumFractionDigits: 3, maximumFractionDigits: 3 })
    : '—'

const canSaveConfig = computed(
  () => enabled.value && props.status?.saveConfigPending === true && !moving.value,
)

onBeforeUnmount(() => {
  resetConfirm()
  endstopsAbort?.abort()
})
</script>

<template>
  <div class="touch-cal-view">
    <!-- ACTIVE WIZARD 1: MANUAL PROBE / PAPER TEST -->
    <div v-if="manualProbe?.isActive" class="touch-cal-wizard">
      <div class="touch-cal-wizard-head">
        <strong><Crosshair :size="18" />{{ t('Manuelle Z-Kalibrierung (Papiertest)') }}</strong>
        <div class="touch-cal-z-readout">
          <span v-if="manualProbe.zPositionLower != null">Min {{ fmtZ(manualProbe.zPositionLower) }}</span>
          <strong>Z {{ fmtZ(manualProbe.zPosition) }} mm</strong>
          <span v-if="manualProbe.zPositionUpper != null">Max {{ fmtZ(manualProbe.zPositionUpper) }}</span>
        </div>
      </div>

      <div class="touch-cal-steps-grid">
        <button
          v-for="delta in MANUAL_PROBE_STEPS"
          :key="delta"
          type="button"
          class="touch-btn touch-btn-lg touch-btn-surface"
          :disabled="!enabled"
          @click="send({ action: 'manual_probe_testz', delta })"
        >
          <ArrowDown v-if="delta < 0" :size="17" />
          <ArrowUp v-else :size="17" />
          {{ delta > 0 ? `+${delta}` : delta }} mm
        </button>
      </div>

      <div class="touch-cal-wizard-actions">
        <button
          type="button"
          class="touch-btn touch-btn-lg touch-btn-danger-soft"
          :disabled="!enabled"
          @click="send({ action: 'manual_probe_abort' })"
        >
          <X :size="18" />{{ t('Abbrechen') }}
        </button>
        <button
          type="button"
          class="touch-btn touch-btn-lg touch-btn-accent"
          :disabled="!enabled"
          @click="send({ action: 'manual_probe_accept' })"
        >
          <Check :size="18" />{{ t('Übernehmen') }} (ACCEPT)
        </button>
      </div>
    </div>

    <!-- ACTIVE WIZARD 2: BED SCREWS ADJUST -->
    <div v-else-if="bedScrews?.isActive" class="touch-cal-wizard">
      <div class="touch-cal-wizard-head">
        <strong><Wrench :size="18" />{{ t('Bettschrauben-Kalibrierung aktiv') }}</strong>
        <span class="touch-pill accent">
          {{ t('Akzeptiert') }}: {{ bedScrews.acceptedScrews ?? 0 }}
          <template v-if="bedScrews.state"> · {{ bedScrews.state }}</template>
        </span>
      </div>
      <p class="touch-cal-wizard-hint">
        {{ t('Papier zwischen Düse und Bett prüfen. Nach dem Drehen „Nachgestellt“ tippen, sonst „Akzeptieren“.') }}
      </p>
      <div class="touch-cal-wizard-actions three">
        <button
          type="button"
          class="touch-btn touch-btn-lg touch-btn-danger-soft"
          :disabled="!enabled"
          @click="send({ action: 'bed_screws_abort' })"
        >
          <X :size="18" />{{ t('Abbrechen') }}
        </button>
        <button
          type="button"
          class="touch-btn touch-btn-lg touch-btn-surface"
          :disabled="!enabled"
          @click="send({ action: 'bed_screws_adjusted' })"
        >
          <Wrench :size="18" />{{ t('Nachgestellt') }}
        </button>
        <button
          type="button"
          class="touch-btn touch-btn-lg touch-btn-accent"
          :disabled="!enabled"
          @click="send({ action: 'bed_screws_accept' })"
        >
          <Check :size="18" />{{ t('Akzeptieren') }}
        </button>
      </div>
    </div>

    <!-- STANDBY CALIBRATION LAUNCHER -->
    <template v-else>
      <div v-if="!allHomed && online" class="touch-cal-note">
        {{ t('Für Bewegungskalibrierungen zuerst alle Achsen homen.') }}
      </div>

      <div class="touch-cal-grid">
        <button
          v-if="caps.probeCalibrate"
          type="button"
          class="touch-btn touch-cal-card touch-btn-surface"
          :disabled="!canStartMotionCal"
          @click="send({ action: 'probe_calibrate_start' })"
        >
          <Crosshair :size="18" />
          <strong>{{ t('Papiertest (Probe)') }}</strong>
          <small>PROBE_CALIBRATE</small>
        </button>

        <button
          v-if="caps.zEndstopCalibrate"
          type="button"
          class="touch-btn touch-cal-card touch-btn-surface"
          :disabled="!canStartMotionCal"
          @click="send({ action: 'z_endstop_calibrate_start' })"
        >
          <Crosshair :size="18" />
          <strong>{{ t('Z-Endstop (Papier)') }}</strong>
          <small>Z_ENDSTOP_CALIBRATE</small>
        </button>

        <button
          v-if="caps.bedScrews"
          type="button"
          class="touch-btn touch-cal-card touch-btn-surface"
          :disabled="!canStartMotionCal"
          @click="send({ action: 'bed_screws_start' })"
        >
          <Wrench :size="18" />
          <strong>{{ t('Bettschrauben') }}</strong>
          <small>BED_SCREWS_ADJUST</small>
        </button>

        <button
          v-if="caps.screwsTilt"
          type="button"
          class="touch-btn touch-cal-card touch-btn-surface"
          :disabled="!canStartMotionCal"
          @click="send({ action: 'screws_tilt_calculate' })"
        >
          <SlidersHorizontal :size="18" />
          <strong>{{ t('Schrauben-Neigung') }}</strong>
          <small>SCREWS_TILT_CALCULATE</small>
        </button>

        <button
          v-if="caps.probeAccuracy"
          type="button"
          class="touch-btn touch-cal-card touch-btn-surface"
          :disabled="!canStartMotionCal"
          @click="send({ action: 'probe_accuracy' })"
        >
          <Crosshair :size="18" />
          <strong>{{ t('Probe-Genauigkeit') }}</strong>
          <small>PROBE_ACCURACY</small>
        </button>

        <button
          v-if="caps.fineQgl"
          type="button"
          class="touch-btn touch-cal-card"
          :class="confirmKey === 'fine_qgl' ? 'touch-btn-amber' : 'touch-btn-surface'"
          :disabled="!canStartMotionCal"
          @click="runConfirmed('fine_qgl', { action: 'calibrate_fine_qgl' })"
        >
          <Layers :size="18" />
          <strong>{{ confirmKey === 'fine_qgl' ? t('Starten?') : t('Fein-QGL') }}</strong>
          <small>FINE_QUAD_GANTRY_LEVEL</small>
        </button>

        <button
          v-if="caps.beaconAllZ"
          type="button"
          class="touch-btn touch-cal-card"
          :class="confirmKey === 'beacon_all_z' ? 'touch-btn-amber' : 'touch-btn-surface'"
          :disabled="!canStartMotionCal"
          @click="runConfirmed('beacon_all_z', { action: 'calibrate_beacon_all_z', probeTemp: 150 })"
        >
          <Crosshair :size="18" />
          <strong>{{ confirmKey === 'beacon_all_z' ? t('Starten?') : t('Beacon Z (Alle)') }}</strong>
          <small>150 °C · T0–T{{ Math.max(0, (caps.toolCount ?? 6) - 1) }}</small>
        </button>

        <button
          v-if="caps.nudgeAll"
          type="button"
          class="touch-btn touch-cal-card"
          :class="confirmKey === 'nudge_all' ? 'touch-btn-amber' : 'touch-btn-surface'"
          :disabled="!enabled || moving || status?.detectionConflict || status?.toolchangerState === 'error'"
          @click="runConfirmed('nudge_all', { action: 'calibrate_nudge_all' })"
        >
          <Crosshair :size="18" />
          <strong>{{ confirmKey === 'nudge_all' ? t('Starten?') : t('Nudge XY (Alle)') }}</strong>
          <small>NUDGE_CALIBRATE_ALL</small>
        </button>

        <button
          v-if="canSaveConfig"
          type="button"
          class="touch-btn touch-cal-card"
          :class="confirmKey === 'save_config' ? 'touch-btn-amber' : 'touch-btn-accent'"
          @click="runConfirmed('save_config', { action: 'save_config' })"
        >
          <Save :size="18" />
          <strong>{{ confirmKey === 'save_config' ? t('Jetzt speichern?') : 'SAVE_CONFIG' }}</strong>
          <small>{{ t('Startet Klipper neu') }}</small>
        </button>

        <button
          type="button"
          class="touch-btn touch-cal-card touch-btn-surface"
          :disabled="!online || loadingEndstops"
          @click="queryEndstops"
        >
          <RefreshCw :size="18" :class="{ spinning: loadingEndstops }" />
          <strong>{{ t('Endschalter') }}</strong>
          <small>QUERY_ENDSTOPS</small>
        </button>
      </div>

      <div v-if="endstops.length" class="touch-endstops-strip">
        <span
          v-for="es in endstops"
          :key="es.name"
          class="touch-pill"
          :class="es.triggered ? 'amber' : 'ok'"
        >
          {{ es.name }}: {{ es.triggered ? 'TRIGGERED' : 'open' }}
        </span>
      </div>
    </template>
  </div>
</template>
