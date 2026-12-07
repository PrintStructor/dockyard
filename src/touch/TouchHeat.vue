<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Flame, Thermometer, Snowflake, Fan, Layers, X } from '@lucide/vue'
import { t, locale } from '../i18n.mjs'
import { heatState } from '../../server/status.mjs'

const props = defineProps({
  status: Object,
  online: Boolean,
  pending: Boolean,
  send: Function,
  presets: { type: Array, default: () => [] },
})

const emit = defineEmits(['open-numpad'])

const allTools = ref(false)
const presetSheetOpen = ref(false)
const confirmCooldown = ref(false)
let cooldownTimer = null

const isToolchanger = computed(() => Boolean(props.status?.isToolchanger))
const tools = computed(() => props.status?.tools ?? [])
const bed = computed(() => props.status?.bed ?? {})
const genericHeaters = computed(() => props.status?.genericHeaters ?? [])
const tempFans = computed(() => (props.status?.sensors ?? []).filter(s => s.kind === 'temperature_fan'))

const busy = computed(() => props.pending || Boolean(props.status?.control?.job))
const enabled = computed(() => props.online && props.status?.klipperState === 'ready' && !busy.value)
const isPrinting = computed(() => props.status?.printState === 'printing')
const isPaused = computed(() => props.status?.printState === 'paused')
const moving = computed(
  () => ['printing', 'paused'].includes(props.status?.printState) || props.status?.idleState === 'Printing' || props.status?.loadWatchActive,
)

watch(moving, isMoving => {
  if (isMoving) allTools.value = false
})

function resetCooldownConfirm() {
  confirmCooldown.value = false
  clearTimeout(cooldownTimer)
  cooldownTimer = null
}

onBeforeUnmount(() => resetCooldownConfirm())

const number = (value, digits = 1) =>
  typeof value === 'number' && Number.isFinite(value)
    ? value.toLocaleString(locale.value, { minimumFractionDigits: digits, maximumFractionDigits: digits })
    : '—'

function heatClass(heater) {
  const s = heatState(heater)
  if (!props.online) return 'idle'
  if (s === 'Heizt auf') return 'heating'
  if (s === 'Auf Solltemperatur') return 'holding'
  if (s === 'Heizung aus · heiß' || s === 'Über Solltemperatur') return 'cooling'
  return 'idle'
}

function editTool(toolId) {
  if (!enabled.value) return
  if (allTools.value && isToolchanger.value) {
    if (moving.value) return
    const limits = props.status?.capabilities?.toolMax ?? []
    const max = limits.length && limits.every(Number.isFinite) ? Math.min(...limits) : 300
    emit('open-numpad', {
      title: t('Alle Tools T0–T{0}', [tools.value.length - 1]),
      unit: '°C',
      initialValue: tools.value[toolId]?.target ?? tools.value[0]?.target ?? 0,
      min: 0,
      max,
      presets: [
        { label: t('Aus'), value: 0 },
        { label: '140°', value: 140 },
        { label: '210°', value: 210 },
        { label: '240°', value: 240 },
      ],
      onConfirm: target => props.send({ action: 'temperature_all', target }),
    })
    return
  }
  const toolObj = tools.value[toolId] ?? {}
  const max = props.status?.capabilities?.toolMax?.[toolId] ?? 300
  emit('open-numpad', {
    title: isToolchanger.value ? t('Werkzeug T{0}', [toolId]) : t('Extruder'),
    unit: '°C',
    initialValue: toolObj.target ?? 0,
    min: 0,
    max,
    presets: [
      { label: t('Aus'), value: 0 },
      { label: '140°', value: 140 },
      { label: '210°', value: 210 },
      { label: '240°', value: 240 },
      { label: '260°', value: 260 },
    ],
    onConfirm: target =>
      props.send({ action: 'temperature', heater: toolId ? `extruder${toolId}` : 'extruder', target }),
  })
}

function editBed() {
  if (!enabled.value) return
  emit('open-numpad', {
    title: t('Druckbett'),
    unit: '°C',
    initialValue: bed.value.target ?? 0,
    min: 0,
    max: props.status?.capabilities?.bedMax ?? 120,
    presets: [
      { label: t('Aus'), value: 0 },
      { label: '60°', value: 60 },
      { label: '80°', value: 80 },
      { label: '105°', value: 105 },
      { label: '110°', value: 110 },
    ],
    onConfirm: target => props.send({ action: 'temperature', heater: 'heater_bed', target }),
  })
}

function editGenericHeater(gh) {
  if (!enabled.value) return
  emit('open-numpad', {
    title: t(gh.label),
    unit: '°C',
    initialValue: gh.target ?? 0,
    min: 0,
    max: gh.maxTemp ?? 120,
    presets: [
      { label: t('Aus'), value: 0 },
      { label: '45°', value: 45 },
      { label: '55°', value: 55 },
      { label: '65°', value: 65 },
    ],
    onConfirm: target => props.send({ action: 'temperature', heater: gh.id, target }),
  })
}

function editTempFan(sensor) {
  if (!props.online || props.status?.klipperState !== 'ready') return
  emit('open-numpad', {
    title: t(sensor.label),
    unit: '°C',
    initialValue: sensor.target ?? 0,
    min: 0,
    max: sensor.maxTemp ?? 100,
    presets: [
      { label: t('Aus'), value: 0 },
      { label: '35°', value: 35 },
      { label: '45°', value: 45 },
      { label: '55°', value: 55 },
    ],
    onConfirm: target => props.send({ action: 'temperature_fan', fan: sensor.name, target }),
  })
}

const chamberCap = computed(() => props.status?.capabilities?.chamberHeater ?? null)

function isMixedPreset(preset) {
  if (!Array.isArray(preset?.tools) || preset.tools.length <= 1) return false
  const count = Math.max(tools.value.length, preset.tools.length)
  if (count <= 1) return false
  const normalized = Array.from({ length: count }, (_, idx) => {
    const v = preset.tools[idx]
    return Number.isFinite(v) && v > 0 ? Math.round(v) : null
  })
  const first = normalized[0]
  return normalized.some(v => v !== first)
}

function presetSummary(preset) {
  const b = Number.isFinite(preset?.bed) ? `${Math.round(preset.bed)}°` : '—'
  const c = chamberCap.value && Number.isFinite(preset?.chamber) ? ` · K${Math.round(preset.chamber)}°` : ''
  if (isToolchanger.value && isMixedPreset(preset)) {
    return `Mix · ${b}${c}`
  }
  const firstTool = Array.isArray(preset?.tools) ? preset.tools.find(v => Number.isFinite(v)) : null
  const e = firstTool != null ? `${Math.round(firstTool)}` : '—'
  return `${e}/${b}${c}`
}

function presetDetailLine(preset) {
  const parts = []
  if (isToolchanger.value && isMixedPreset(preset)) {
    preset.tools.forEach((temp, id) => {
      if (Number.isFinite(temp)) parts.push(`T${id} ${Math.round(temp)}°`)
    })
  } else {
    const firstTool = Array.isArray(preset?.tools) ? preset.tools.find(v => Number.isFinite(v)) : null
    if (firstTool != null) parts.push(`${isToolchanger.value ? t('Düse') : t('Extruder')} ${Math.round(firstTool)}°`)
  }
  if (Number.isFinite(preset?.bed)) parts.push(`${t('Bett')} ${Math.round(preset.bed)}°`)
  if (chamberCap.value && Number.isFinite(preset?.chamber)) parts.push(`${t('Kammer')} ${Math.round(preset.chamber)}°`)
  return parts.join(' · ')
}

const maxBarPresets = computed(() => (isToolchanger.value ? 3 : 4))
const hasMorePresets = computed(() => (props.presets?.length ?? 0) > maxBarPresets.value)
const barPresets = computed(() =>
  (props.presets ?? []).slice(0, hasMorePresets.value ? maxBarPresets.value - 1 : maxBarPresets.value),
)

async function applyPreset(preset) {
  if (!enabled.value || isPrinting.value) return
  presetSheetOpen.value = false
  const activeId = Number.isInteger(props.status?.active) && props.status.active >= 0 ? props.status.active : null
  const b = Number.isFinite(preset?.bed) ? Math.round(preset.bed) : null
  const ch =
    chamberCap.value && Number.isFinite(preset?.chamber) && preset.chamber <= chamberCap.value.maxTemp
      ? Math.round(preset.chamber)
      : null

  if (isToolchanger.value) {
    if (isMixedPreset(preset)) {
      if (moving.value) return
      const toolMap = {}
      preset.tools.forEach((temp, id) => {
        if (id < tools.value.length && Number.isFinite(temp)) toolMap[id] = Math.round(temp)
      })
      const payload = { action: 'preheat' }
      if (Object.keys(toolMap).length) payload.tools = toolMap
      if (b != null) payload.bed = b
      if (ch != null) payload.chamber = ch
      if (!payload.tools && payload.bed == null && payload.chamber == null) return
      await props.send(payload)
      return
    }
    const uniformExt = Array.isArray(preset?.tools) ? preset.tools.find(v => Number.isFinite(v)) : null
    if (allTools.value) {
      if (moving.value) return
      const payload = { action: 'preheat', allTools: true }
      if (uniformExt != null) payload.extruder = Math.round(uniformExt)
      if (b != null) payload.bed = b
      if (ch != null) payload.chamber = ch
      if (payload.extruder == null && payload.bed == null && payload.chamber == null) return
      await props.send(payload)
      return
    }
    // Single-tool preheat on 6-TC: only heat active mounted tool (never silently heat parked T0 or a disabled null slot!)
    const activeSlot =
      activeId != null && Array.isArray(preset?.tools)
        ? preset.tools.length > 1
          ? preset.tools[activeId]
          : preset.tools[0]
        : null
    const ext = Number.isFinite(activeSlot) ? Math.round(activeSlot) : null
    const payload = { action: 'preheat' }
    if (ext != null && activeId != null) {
      payload.extruder = ext
      payload.tool = activeId
    }
    if (b != null) payload.bed = b
    if (ch != null) payload.chamber = ch
    if (payload.extruder == null && payload.bed == null && payload.chamber == null) return
    await props.send(payload)
    return
  }

  const ext = Number.isFinite(preset?.tools?.[0]) ? Math.round(preset.tools[0]) : null
  const payload = { action: 'preheat' }
  if (ext != null) payload.extruder = ext
  if (b != null) payload.bed = b
  if (ch != null) payload.chamber = ch
  if (payload.extruder == null && payload.bed == null && payload.chamber == null) return
  await props.send(payload)
}

function handleCooldownAll() {
  if (!enabled.value || isPrinting.value) return
  if (isPaused.value && !confirmCooldown.value) {
    confirmCooldown.value = true
    clearTimeout(cooldownTimer)
    cooldownTimer = setTimeout(resetCooldownConfirm, 5000)
    return
  }
  resetCooldownConfirm()
  props.send({ action: 'heaters_off' })
}
</script>

<template>
  <section class="touch-heat-view" :aria-label="t('Heizen')">
    <div v-if="allTools && isToolchanger" class="touch-all-tools-banner">
      <Layers :size="15" />
      <span>{{ t('Alle-Tools-Modus aktiv · Tippen setzt T0–T{0} gemeinsam', [Math.max(0, tools.length - 1)]) }}</span>
    </div>

    <div class="touch-heat-top">
      <div class="touch-heat-cards" :class="{ multi: isToolchanger }">
        <button
          v-for="tool in tools"
          :key="tool.id"
          type="button"
          class="touch-heater-tile"
          :class="[
            heatClass(tool),
            {
              mounted: isToolchanger && online && tool.detected,
              'all-armed': isToolchanger && allTools && !moving,
            },
          ]"
          :disabled="!enabled || (isToolchanger && allTools && moving)"
          @click="editTool(tool.id)"
        >
          <span class="touch-heater-label">
            <Flame :size="14" />{{ isToolchanger ? `T${tool.id}` : t('Extruder') }}
          </span>
          <strong class="touch-heater-temp">{{ number(tool.temperature, 1) }}°</strong>
          <small class="touch-heater-target">{{ tool.target > 0 ? `→ ${Math.round(tool.target)}°C` : t('Aus') }}</small>
          <div class="touch-tile-pwm">
            <div class="touch-tile-pwm-fill" :style="{ width: `${Math.round((tool.power ?? 0) * 100)}%` }" />
          </div>
        </button>

        <button
          type="button"
          class="touch-heater-tile bed"
          :class="heatClass(bed)"
          :disabled="!enabled"
          @click="editBed"
        >
          <span class="touch-heater-label"><Thermometer :size="14" />{{ t('Druckbett') }}</span>
          <strong class="touch-heater-temp">{{ number(bed.temperature, 1) }}°</strong>
          <small class="touch-heater-target">{{ bed.target > 0 ? `→ ${Math.round(bed.target)}°C` : t('Aus') }}</small>
          <div class="touch-tile-pwm">
            <div class="touch-tile-pwm-fill" :style="{ width: `${Math.round((bed.power ?? 0) * 100)}%` }" />
          </div>
        </button>

        <button
          v-for="gh in genericHeaters"
          :key="gh.id"
          type="button"
          class="touch-heater-tile"
          :class="heatClass(gh)"
          :disabled="!enabled"
          @click="editGenericHeater(gh)"
        >
          <span class="touch-heater-label"><Flame :size="14" />{{ t(gh.label) }}</span>
          <strong class="touch-heater-temp">{{ number(gh.temperature, 1) }}°</strong>
          <small class="touch-heater-target">{{ gh.target > 0 ? `→ ${Math.round(gh.target)}°C` : t('Aus') }}</small>
        </button>

        <button
          v-for="tf in tempFans"
          :key="tf.id"
          type="button"
          class="touch-heater-tile"
          :disabled="!online || status?.klipperState !== 'ready'"
          @click="editTempFan(tf)"
        >
          <span class="touch-heater-label"><Fan :size="14" />{{ t(tf.label) }}</span>
          <strong class="touch-heater-temp">{{ number(tf.temperature, 1) }}°</strong>
          <small class="touch-heater-target">{{ tf.target > 0 ? `→ ${Math.round(tf.target)}°C` : t('Aus') }}</small>
        </button>
      </div>
    </div>

    <div class="touch-heat-bar">
      <button
        v-if="isToolchanger"
        type="button"
        class="touch-btn"
        :class="allTools ? 'touch-btn-accent' : 'touch-btn-surface'"
        :aria-pressed="allTools"
        :disabled="moving"
        @click="allTools = !allTools"
      >
        <Layers :size="16" />{{ t('Alle Tools') }}
      </button>

      <button
        v-for="preset in barPresets"
        :key="preset.name"
        type="button"
        class="touch-btn touch-btn-surface"
        :disabled="!enabled || isPrinting || (isToolchanger && isMixedPreset(preset) && moving)"
        @click="applyPreset(preset)"
      >
        <strong>{{ preset.name }}</strong>
        <small>{{ presetSummary(preset) }}</small>
      </button>

      <button
        v-if="hasMorePresets"
        type="button"
        class="touch-btn touch-btn-surface"
        :disabled="!enabled || isPrinting"
        @click="presetSheetOpen = true"
      >
        <strong>{{ t('Mehr') }}</strong>
        <small>{{ presets.length }}</small>
      </button>

      <button
        type="button"
        class="touch-btn"
        :class="confirmCooldown ? 'touch-btn-amber' : 'touch-btn-danger-soft'"
        :disabled="!enabled || isPrinting"
        @click="handleCooldownAll"
      >
        <Snowflake :size="17" />{{ confirmCooldown ? t('Wirklich?') : t('Alle aus') }}
      </button>
    </div>

    <!-- ALL PRESETS SHEET -->
    <div
      v-if="presetSheetOpen"
      class="touch-overlay"
      role="dialog"
      aria-modal="true"
      :aria-label="t('Vorheiz-Presets')"
      @click.self="presetSheetOpen = false"
    >
      <div class="touch-sheet touch-spool-sheet">
        <div class="touch-sheet-head">
          <h2><Flame :size="18" />{{ t('Vorheiz-Presets') }} ({{ presets.length }})</h2>
          <button
            type="button"
            class="touch-btn touch-btn-ghost touch-btn-icon"
            :aria-label="t('Schließen')"
            @click="presetSheetOpen = false"
          >
            <X :size="20" />
          </button>
        </div>
        <div class="touch-preset-sheet-grid">
          <button
            v-for="preset in presets"
            :key="preset.name"
            type="button"
            class="touch-btn touch-btn-surface touch-preset-sheet-item"
            :disabled="!enabled || isPrinting || (isToolchanger && isMixedPreset(preset) && moving)"
            @click="applyPreset(preset)"
          >
            <span class="touch-preset-sheet-top">
              <strong>{{ preset.name }}</strong>
              <span v-if="isToolchanger && isMixedPreset(preset)" class="touch-pill accent">Mix</span>
            </span>
            <small>{{ presetDetailLine(preset) }}</small>
          </button>
        </div>
      </div>
    </div>
  </section>
</template>
