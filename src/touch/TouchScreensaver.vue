<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { Flame, Printer, Thermometer } from '@lucide/vue'
import { t, locale } from '../i18n.mjs'

const props = defineProps({
  printerName: { type: String, default: 'DOCKYARD' },
  status: { type: Object, default: null },
  online: Boolean,
})

const emit = defineEmits(['wake'])

const now = ref(new Date())
const driftIndex = ref(0)
let clockTimer = null
let tickCount = 0

const DRIFT_POSITIONS = [
  { x: 0, y: 0 },
  { x: 24, y: -12 },
  { x: -20, y: 14 },
  { x: 18, y: 16 },
  { x: -24, y: -10 },
]

onMounted(() => {
  clockTimer = setInterval(() => {
    now.value = new Date()
    tickCount += 1
    if (tickCount % 4 === 0) {
      driftIndex.value = (driftIndex.value + 1) % DRIFT_POSITIONS.length
    }
  }, 15_000)
})

onBeforeUnmount(() => {
  clearInterval(clockTimer)
})

const timeLabel = computed(() =>
  now.value.toLocaleTimeString(locale.value, { hour: '2-digit', minute: '2-digit' }),
)

const dateLabel = computed(() =>
  now.value.toLocaleDateString(locale.value, { weekday: 'short', day: '2-digit', month: 'short' }),
)

const isPrintActive = computed(() => props.online && ['printing', 'paused'].includes(props.status?.printState))
const progressPercent = computed(() =>
  Number.isFinite(props.status?.progress) ? Math.round(Math.max(0, Math.min(1, props.status.progress)) * 100) : null,
)

const shownTools = computed(() => {
  const tools = props.status?.tools ?? []
  if (!tools.length) return []
  if (!props.status?.isToolchanger) return [tools[0]]
  const hot = tools.filter(tl => (tl.target ?? 0) > 0 || (tl.temperature ?? 0) >= 50)
  if (hot.length > 0) return hot
  const idx = Number.isInteger(props.status?.active) && props.status.active >= 0 ? props.status.active : 0
  return [tools[idx] ?? tools[0]]
})

const driftTransform = computed(() => {
  const pos = DRIFT_POSITIONS[driftIndex.value]
  return { transform: `translate3d(${pos.x}px, ${pos.y}px, 0)` }
})

// First-Tap-Wake-Guard: consume pointerdown/click strictly so waking NEVER presses a button underneath.
function handleWake(event) {
  event?.preventDefault?.()
  event?.stopPropagation?.()
  emit('wake')
}
</script>

<template>
  <div
    class="touch-screensaver"
    role="button"
    tabindex="0"
    :aria-label="t('Tippen zum Aufwecken')"
    @pointerdown.prevent.stop="handleWake"
    @click.prevent.stop="handleWake"
    @keydown.enter.prevent="handleWake"
    @keydown.space.prevent="handleWake"
  >
    <div class="touch-screensaver-inner" :style="driftTransform">
      <div class="touch-screensaver-brand">
        <span class="touch-accent-dot" aria-hidden="true" />
        <span>{{ printerName }}</span>
      </div>
      <div class="touch-screensaver-clock">{{ timeLabel }}</div>
      <div class="touch-screensaver-date">{{ dateLabel }}</div>

      <div v-if="isPrintActive" class="touch-screensaver-print">
        <Printer :size="15" />
        <strong>{{ progressPercent != null ? `${progressPercent} %` : t('Druckt') }}</strong>
        <span v-if="status.filename">{{ status.filename }}</span>
      </div>

      <div v-if="online && status" class="touch-screensaver-temps">
        <span v-for="tl in shownTools" :key="tl.id">
          <Flame :size="15" />
          <template v-if="status.isToolchanger">T{{ tl.id }} </template>
          {{ tl.temperature != null ? `${Math.round(tl.temperature)}°` : '—' }}
          <small v-if="tl.target > 0">/ {{ Math.round(tl.target) }}°</small>
        </span>
        <span v-if="status.bed">
          <Thermometer :size="15" />
          {{ status.bed.temperature != null ? `${Math.round(status.bed.temperature)}°` : '—' }}
          <small v-if="status.bed.target > 0">/ {{ Math.round(status.bed.target) }}°</small>
        </span>
      </div>

      <p class="touch-screensaver-hint">{{ t('Tippen zum Aufwecken') }}</p>
    </div>
  </div>
</template>
