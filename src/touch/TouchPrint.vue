<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  FileCode2,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
  Play,
  X,
  AlertTriangle,
  Clock,
  FolderOpen,
  History,
  ArrowUp,
  Flame,
} from '@lucide/vue'
import { t, locale } from '../i18n.mjs'
import { printControlReason } from '../print-control-state.mjs'
import { withPrinterParam } from './touch-config.mjs'

const props = defineProps({
  status: Object,
  online: Boolean,
  pending: Boolean,
  send: Function,
  printerId: { type: String, default: '' },
})

const emit = defineEmits(['started'])

const PAGE_SIZE = 6
const viewMode = ref('files') // 'files' | 'recent'
const files = ref([])
const dirs = ref([])
const recentJobs = ref([])
const activeFolder = ref('')
const loading = ref(false)
const error = ref('')
const page = ref(0)

const selectedFile = ref(null)
const selectedMeta = ref(null)
const loadingMeta = ref(false)
const confirmPreheat = ref(false)
let filesAbort = null
let metaAbort = null
let confirmPreheatTimer = null

function resetPreheatConfirm() {
  confirmPreheat.value = false
  clearTimeout(confirmPreheatTimer)
  confirmPreheatTimer = null
}

async function loadFiles(dir = activeFolder.value) {
  filesAbort?.abort()
  filesAbort = new AbortController()
  loading.value = true
  error.value = ''
  try {
    const base = dir ? `/api/print/files?dir=${encodeURIComponent(dir)}` : '/api/print/files'
    const res = await fetch(withPrinterParam(base, props.printerId), { signal: filesAbort.signal })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || 'Druckdateien nicht erreichbar.')
    files.value = Array.isArray(data.files) ? data.files : []
    dirs.value = Array.isArray(data.dirs) ? data.dirs : []
    if (Array.isArray(data.recentJobs)) {
      const seen = new Set()
      recentJobs.value = data.recentJobs.filter(j => {
        if (!j?.fileExists || !j.filename || seen.has(j.filename)) return false
        seen.add(j.filename)
        return true
      })
    }
    page.value = 0
  } catch (err) {
    if (err?.name === 'AbortError') return
    error.value = err.message || 'Druckdateien nicht erreichbar.'
  } finally {
    loading.value = false
  }
}

watch(
  () => props.printerId,
  () => {
    activeFolder.value = ''
    viewMode.value = 'files'
    selectedFile.value = null
    selectedMeta.value = null
    loadFiles('')
  },
)

watch(activeFolder, dir => {
  selectedFile.value = null
  selectedMeta.value = null
  loadFiles(dir)
})

onMounted(() => loadFiles())
onBeforeUnmount(() => {
  filesAbort?.abort()
  metaAbort?.abort()
  resetPreheatConfirm()
})

// Immediate folders + files in activeFolder so folders #5+ are 100% reachable AND thumbnails load inside subfolders!
const currentItems = computed(() => {
  if (viewMode.value === 'recent') {
    const byPath = new Map(files.value.map(f => [f.path, f]))
    return recentJobs.value.map(job => {
      const f = byPath.get(job.filename)
      return {
        kind: 'file',
        path: job.filename,
        name: job.name || job.filename.split('/').pop(),
        thumbnail: f?.thumbnail ?? null,
        estimatedTime: f?.estimatedTime ?? job.printDuration ?? null,
        filamentWeight: f?.filamentWeight ?? null,
        size: f?.size ?? null,
        jobStatus: job.status ?? null,
      }
    })
  }
  const folderEntries = dirs.value.map(d => ({
    kind: 'dir',
    path: d.path,
    name: d.name,
  }))
  const fileEntries = files.value
    .filter(f => (f.dir || '') === activeFolder.value)
    .map(f => ({ kind: 'file', ...f }))
  return [...folderEntries, ...fileEntries]
})

const totalPages = computed(() => Math.max(1, Math.ceil(currentItems.value.length / PAGE_SIZE)))
const pageItems = computed(() => {
  const start = page.value * PAGE_SIZE
  return currentItems.value.slice(start, start + PAGE_SIZE)
})

function goUpFolder() {
  if (!activeFolder.value) return
  const parts = activeFolder.value.split('/')
  parts.pop()
  activeFolder.value = parts.join('/')
}

function thumbUrl(relPath) {
  if (!relPath) return ''
  return withPrinterParam(`/api/print/thumbnail?path=${encodeURIComponent(relPath)}`, props.printerId)
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return ''
  const total = Math.floor(seconds)
  const hrs = Math.floor(total / 3600)
  const mins = Math.floor((total % 3600) / 60)
  if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, '0')}m`
  return `${Math.max(1, mins)}m`
}

function formatWeight(g) {
  if (!Number.isFinite(g) || g <= 0) return ''
  return `${g.toLocaleString(locale.value, { maximumFractionDigits: 0 })} g`
}

async function openConfirm(file) {
  metaAbort?.abort()
  metaAbort = new AbortController()
  const targetPath = file.path
  selectedFile.value = file
  selectedMeta.value = null
  loadingMeta.value = true
  try {
    const url = withPrinterParam(`/api/print/metadata?filename=${encodeURIComponent(targetPath)}`, props.printerId)
    const res = await fetch(url, { signal: metaAbort.signal })
    if (res.ok && selectedFile.value?.path === targetPath) {
      selectedMeta.value = await res.json().catch(() => null)
    }
  } catch {
    // Metadata optional
  } finally {
    if (selectedFile.value?.path === targetPath) loadingMeta.value = false
  }
}

function closeConfirm() {
  metaAbort?.abort()
  resetPreheatConfirm()
  selectedFile.value = null
  selectedMeta.value = null
}

const usedTools = computed(() => (selectedMeta.value?.tools ?? []).filter(item => item.used))

const startReason = computed(() => {
  if (!selectedFile.value) return 'Keine Druckdatei ausgewählt.'
  return printControlReason(props.status, 'print_start', props.online, props.pending)
})

const normalizeMat = value =>
  String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')

const preflightWarnings = computed(() => {
  if (!selectedFile.value || !props.online || !props.status) return []
  const warnings = []
  if (props.status.isToolchanger) {
    if (props.status.toolchangerState && props.status.toolchangerState !== 'ready') {
      warnings.push(t('Toolchanger ist nicht bereit ({0}).', [props.status.toolchangerState]))
    }
    if (props.status.detectionMismatch) {
      warnings.push(t('Werkzeugerkennung stimmt nicht überein — vor Druckstart prüfen.'))
    }
    for (const u of usedTools.value) {
      const liveTool = props.status.tools?.[u.id]
      if (liveTool?.filamentEnabled === true && liveTool?.filamentDetected === false) {
        warnings.push(t('Kein Filament an T{0} erkannt (für diesen Druck benötigt).', [u.id]))
      }
      const toolSpool = props.status.spoolman?.toolSpools?.[u.id] ?? liveTool?.spool ?? null
      if (toolSpool) {
        if (Number.isFinite(toolSpool.remainingWeight) && Number.isFinite(u.weight) && toolSpool.remainingWeight < u.weight) {
          warnings.push(
            t('T{0} Spule reicht evtl. nicht ({1} g übrig, {2} g nötig).', [
              u.id,
              Math.round(toolSpool.remainingWeight),
              Math.round(u.weight),
            ]),
          )
        }
        const spMat = normalizeMat(toolSpool.material)
        const gcMat = normalizeMat(u.type)
        if (spMat && gcMat && !spMat.includes(gcMat) && !gcMat.includes(spMat)) {
          warnings.push(t('T{0} Material weicht ab: Spule {1}, G-Code {2}.', [u.id, toolSpool.material, u.type]))
        }
      }
    }
  } else {
    const spool = props.status.spoolman?.activeSpool
    const needed = selectedMeta.value?.filamentWeightTotal ?? selectedFile.value?.filamentWeight ?? null
    if (spool && Number.isFinite(spool.remainingWeight) && Number.isFinite(needed) && spool.remainingWeight < needed) {
      warnings.push(
        t('Spule reicht evtl. nicht ({0} g übrig, {1} g nötig).', [Math.round(spool.remainingWeight), Math.round(needed)]),
      )
    }
    const gcodeMat = usedTools.value[0]?.type || selectedMeta.value?.filamentType || ''
    const spMat = normalizeMat(spool?.material)
    const gcMat = normalizeMat(gcodeMat)
    if (spMat && gcMat && !spMat.includes(gcMat) && !gcMat.includes(spMat)) {
      warnings.push(t('Material weicht ab: Spule {0}, G-Code {1}.', [spool.material, gcodeMat]))
    }
  }
  return warnings
})

const gcodePreheatPlan = computed(() => {
  const meta = selectedMeta.value
  if (!meta || !props.status) return null
  const caps = props.status.capabilities ?? {}
  const toolCount = caps.toolCount ?? (props.status.tools?.length || 1)
  const toolMax = Array.isArray(caps.toolMax) ? caps.toolMax : []
  const bedMax = caps.bedMax
  const chamberCap = caps.chamberHeater

  const toolTargets = {}
  const defaultNozzle = Number.isFinite(meta.firstLayerExtrTemp) ? Math.round(meta.firstLayerExtrTemp) : null
  if (usedTools.value.length > 0) {
    for (const u of usedTools.value) {
      if (!Number.isInteger(u.id) || u.id < 0 || u.id >= toolCount) continue
      const temp = Number.isFinite(u.temp) ? Math.round(u.temp) : defaultNozzle
      const max = toolMax[u.id]
      if (temp != null && temp > 0 && max != null && temp <= max) {
        toolTargets[u.id] = temp
      }
    }
  } else if (defaultNozzle != null && defaultNozzle > 0) {
    const fallbackTool = props.status.isToolchanger
      ? Number.isInteger(props.status.active) && props.status.active >= 0
        ? props.status.active
        : null
      : 0
    if (fallbackTool != null && toolMax[fallbackTool] != null && defaultNozzle <= toolMax[fallbackTool]) {
      toolTargets[fallbackTool] = defaultNozzle
    }
  }

  const bedRaw = Number.isFinite(meta.firstLayerBedTemp) ? Math.round(meta.firstLayerBedTemp) : null
  const bed = bedRaw != null && bedRaw > 0 && bedMax != null && bedRaw <= bedMax ? bedRaw : null
  const chamberRaw = Number.isFinite(meta.chamberTemp) ? Math.round(meta.chamberTemp) : null
  const chamber = chamberCap && chamberRaw != null && chamberRaw > 0 && chamberRaw <= chamberCap.maxTemp ? chamberRaw : null

  const toolEntries = Object.entries(toolTargets)
  if (!toolEntries.length && bed == null && chamber == null) return null

  const payload = { action: 'preheat' }
  if (toolEntries.length === 1 && toolCount === 1) {
    payload.extruder = Number(toolEntries[0][1])
  } else if (toolEntries.length >= 1) {
    payload.tools = toolTargets
  }
  if (bed != null) payload.bed = bed
  if (chamber != null) payload.chamber = chamber
  return { payload }
})

const preheatNeedsConfirm = computed(
  () => preflightWarnings.value.length > 0 || usedTools.value.length > 1,
)

const canPreheatFromGcode = computed(
  () =>
    Boolean(gcodePreheatPlan.value) &&
    props.online &&
    props.status?.klipperState === 'ready' &&
    !props.pending &&
    !props.status?.control?.job &&
    !['printing', 'paused'].includes(props.status?.printState) &&
    props.status?.idleState !== 'Printing' &&
    !props.status?.loadWatchActive,
)

async function preheatFromGcode() {
  if (!canPreheatFromGcode.value || !gcodePreheatPlan.value) return
  if (preheatNeedsConfirm.value && !confirmPreheat.value) {
    confirmPreheat.value = true
    clearTimeout(confirmPreheatTimer)
    confirmPreheatTimer = setTimeout(resetPreheatConfirm, 6000)
    return
  }
  resetPreheatConfirm()
  await props.send(gcodePreheatPlan.value.payload)
}

async function startSelectedPrint() {
  if (!selectedFile.value || startReason.value) return
  const filename = selectedFile.value.path
  const ok = await props.send({ action: 'print_start', filename })
  if (ok) {
    closeConfirm()
    emit('started')
  }
}
</script>

<template>
  <section class="touch-print-view" :aria-label="t('Druckdateien')">
    <div class="touch-print-toolbar">
      <div class="touch-folder-bar">
        <button
          type="button"
          class="touch-chip"
          :aria-pressed="viewMode === 'files' && activeFolder === ''"
          @click="() => { viewMode = 'files'; activeFolder = '' }"
        >
          <FolderOpen :size="14" />{{ t('Dateien') }}
        </button>
        <button
          v-if="recentJobs.length"
          type="button"
          class="touch-chip"
          :aria-pressed="viewMode === 'recent'"
          @click="() => { viewMode = 'recent'; page = 0 }"
        >
          <History :size="14" />{{ t('Zuletzt') }} ({{ recentJobs.length }})
        </button>
        <button
          v-if="viewMode === 'files' && activeFolder"
          type="button"
          class="touch-chip touch-folder-crumb"
          @click="goUpFolder"
        >
          <ArrowUp :size="14" />{{ activeFolder.split('/').pop() }}
        </button>
      </div>

      <div class="touch-pager">
        <button
          type="button"
          class="touch-btn touch-btn-surface touch-btn-icon"
          :disabled="page <= 0"
          :aria-label="t('Zurück')"
          @click="page = Math.max(0, page - 1)"
        >
          <ChevronLeft :size="20" />
        </button>
        <span class="touch-page-label">{{ page + 1 }} / {{ totalPages }}</span>
        <button
          type="button"
          class="touch-btn touch-btn-surface touch-btn-icon"
          :disabled="page >= totalPages - 1"
          :aria-label="t('Weiter')"
          @click="page = Math.min(totalPages - 1, page + 1)"
        >
          <ChevronRight :size="20" />
        </button>
        <button
          type="button"
          class="touch-btn touch-btn-surface touch-btn-icon"
          :disabled="loading"
          :aria-label="t('Aktualisieren')"
          @click="loadFiles()"
        >
          <RefreshCw :size="18" :class="{ spinning: loading }" />
        </button>
      </div>
    </div>

    <div v-if="error" class="touch-empty-state">
      <AlertTriangle :size="24" />
      <p>{{ t(error) }}</p>
    </div>

    <div v-else-if="!pageItems.length && !loading" class="touch-empty-state">
      <FileCode2 :size="28" />
      <p>{{ t('Keine G-Code-Dateien gefunden.') }}</p>
    </div>

    <div v-else class="touch-file-grid">
      <button
        v-for="item in pageItems"
        :key="`${item.kind}:${item.path}`"
        type="button"
        class="touch-file-card"
        :class="{ folder: item.kind === 'dir' }"
        @click="item.kind === 'dir' ? (activeFolder = item.path) : openConfirm(item)"
      >
        <div class="touch-file-thumb">
          <FolderOpen v-if="item.kind === 'dir'" :size="30" />
          <img v-else-if="item.thumbnail" :src="thumbUrl(item.thumbnail)" :alt="item.name" loading="lazy" />
          <FileCode2 v-else :size="26" />
        </div>
        <div class="touch-file-meta">
          <strong :title="item.name">{{ item.name }}</strong>
          <span v-if="item.kind === 'dir'">{{ t('Ordner öffnen') }}</span>
          <span v-else>
            <template v-if="item.estimatedTime != null">
              <Clock :size="11" />{{ formatDuration(item.estimatedTime) }}
            </template>
            <template v-if="item.filamentWeight != null"> · {{ formatWeight(item.filamentWeight) }}</template>
            <template v-if="item.estimatedTime == null && item.filamentWeight == null && item.size != null">
              {{ Math.max(1, Math.round(item.size / 1024)) }} KB
            </template>
          </span>
        </div>
      </button>
    </div>

    <!-- PRINT START CONFIRMATION SHEET -->
    <div
      v-if="selectedFile"
      class="touch-overlay"
      role="dialog"
      aria-modal="true"
      :aria-label="t('Druck starten')"
      @click.self="closeConfirm"
    >
      <div class="touch-sheet touch-print-confirm-sheet">
        <div class="touch-sheet-head">
          <h2>{{ selectedMeta?.name || selectedFile.name }}</h2>
          <button type="button" class="touch-btn touch-btn-ghost touch-btn-icon" :aria-label="t('Schließen')" @click="closeConfirm">
            <X :size="20" />
          </button>
        </div>

        <div class="touch-confirm-body">
          <div class="touch-confirm-thumb">
            <img
              v-if="selectedMeta?.thumbnail || selectedFile.thumbnail"
              :src="thumbUrl(selectedMeta?.thumbnail || selectedFile.thumbnail)"
              :alt="selectedFile.name"
            />
            <FileCode2 v-else :size="38" />
          </div>
          <div class="touch-confirm-info">
            <div class="touch-confirm-stats">
              <span v-if="(selectedMeta?.estimatedTime ?? selectedFile.estimatedTime) != null">
                {{ t('Zeit') }}: <strong>{{ formatDuration(selectedMeta?.estimatedTime ?? selectedFile.estimatedTime) }}</strong>
              </span>
              <span v-if="(selectedMeta?.filamentWeightTotal ?? selectedFile.filamentWeight) != null">
                {{ t('Filament') }}: <strong>{{ formatWeight(selectedMeta?.filamentWeightTotal ?? selectedFile.filamentWeight) }}</strong>
              </span>
              <span v-if="selectedMeta?.layerCount">
                {{ t('Layer') }}: <strong>{{ selectedMeta.layerCount }}</strong>
              </span>
              <span v-if="selectedMeta?.firstLayerExtrTemp != null || selectedMeta?.firstLayerBedTemp != null">
                {{ t('Start') }}:
                <strong>
                  {{ selectedMeta?.firstLayerExtrTemp != null ? `${Math.round(selectedMeta.firstLayerExtrTemp)}°` : '—' }}
                  / {{ selectedMeta?.firstLayerBedTemp != null ? `${Math.round(selectedMeta.firstLayerBedTemp)}°` : '—' }}
                </strong>
              </span>
            </div>

            <div v-if="usedTools.length" class="touch-confirm-tools">
              <span v-for="u in usedTools" :key="u.id" class="touch-pill muted">
                <span
                  v-if="u.color"
                  class="touch-color-dot"
                  :style="{ background: u.color }"
                  aria-hidden="true"
                />
                <strong>T{{ u.id }}</strong>
                <template v-if="u.type"> {{ u.type }}</template>
                <template v-if="u.weight != null"> · {{ formatWeight(u.weight) }}</template>
              </span>
            </div>

            <div v-for="(warn, idx) in preflightWarnings" :key="idx" class="touch-preflight-warn" role="alert">
              <AlertTriangle :size="15" />
              <span>{{ warn }}</span>
            </div>
            <p v-if="startReason" class="touch-confirm-blocked">{{ t(startReason) }}</p>
          </div>
        </div>

        <div class="touch-confirm-actions three">
          <button type="button" class="touch-btn touch-btn-lg touch-btn-ghost" @click="closeConfirm">
            <X :size="18" />{{ t('Abbrechen') }}
          </button>
          <button
            type="button"
            class="touch-btn touch-btn-lg"
            :class="confirmPreheat ? 'touch-btn-amber' : 'touch-btn-surface'"
            :disabled="loadingMeta || !canPreheatFromGcode"
            @click="preheatFromGcode"
          >
            <Flame :size="18" />{{ confirmPreheat ? t('Wirklich?') : t('Vorheizen') }}
          </button>
          <button
            type="button"
            class="touch-btn touch-btn-lg touch-btn-accent"
            :disabled="!!startReason"
            @click="startSelectedPrint"
          >
            <Play :size="20" />{{ t('Druck starten') }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>
