<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { Grid3x3, RotateCcw } from '@lucide/vue'
import { t, locale } from '../i18n.mjs'

const props = defineProps({
  mesh: { type: Object, required: true },
})

const containerEl = ref(null)
const scaleMode = ref('auto') // 'auto' | '1' | '5' | '15'
const showWireframe = ref(true)
const webglError = ref('')

let renderer = null
let scene = null
let camera = null
let controls = null
let resizeObserver = null
let rafId = null
let meshGroup = null
let needsRender = true
let isInteracting = false
let canvasEl = null

const formatMm = value =>
  typeof value === 'number' && Number.isFinite(value)
    ? `${value > 0 ? '+' : ''}${value.toLocaleString(locale.value, { minimumFractionDigits: 3, maximumFractionDigits: 3 })} mm`
    : '—'

const meshMinLabel = computed(() => formatMm(props.mesh?.min))
const meshMaxLabel = computed(() => formatMm(props.mesh?.max))
const meshRangeLabel = computed(() =>
  typeof props.mesh?.range === 'number' && Number.isFinite(props.mesh.range)
    ? `Δ ${props.mesh.range.toLocaleString(locale.value, { minimumFractionDigits: 3, maximumFractionDigits: 3 })} mm`
    : '',
)

// Restrained technical cockpit ramp: slate -> muted teal -> olive -> lime -> warm amber
const RAMP_STOPS = [
  [35 / 255, 66 / 255, 82 / 255],
  [48 / 255, 92 / 255, 96 / 255],
  [102 / 255, 138 / 255, 72 / 255],
  [186 / 255, 224 / 255, 102 / 255],
  [235 / 255, 185 / 255, 108 / 255],
]

function sampleRamp(norm) {
  const clamped = Math.max(0, Math.min(1, norm))
  const scaled = clamped * (RAMP_STOPS.length - 1)
  const i = Math.min(RAMP_STOPS.length - 2, Math.floor(scaled))
  const f = scaled - i
  const a = RAMP_STOPS[i]
  const b = RAMP_STOPS[i + 1]
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f]
}

function disposeGroup(group) {
  if (!group) return
  group.traverse(obj => {
    obj.geometry?.dispose?.()
    if (Array.isArray(obj.material)) obj.material.forEach(m => m?.dispose?.())
    else obj.material?.dispose?.()
  })
}

function computeZMultiplier(range) {
  if (scaleMode.value === '1') return 0.45
  if (scaleMode.value === '5') return 2.2
  if (scaleMode.value === '15') return 5.5
  // Auto: target a clean ~0.48 unit relief height on a 2x2 normalized bed plate
  const safeRange = Math.max(Number(range) || 0, 0.02)
  return Math.max(0.4, Math.min(9, 0.46 / safeRange))
}

function rebuildMesh() {
  if (!scene) return
  if (meshGroup) {
    scene.remove(meshGroup)
    disposeGroup(meshGroup)
    meshGroup = null
  }
  const matrix = props.mesh?.matrix
  if (!Array.isArray(matrix) || matrix.length < 2) return
  const rows = matrix.length
  const cols = Array.isArray(matrix[0]) ? matrix[0].length : 0
  if (cols < 2) return

  const minVal = Number.isFinite(props.mesh.min) ? props.mesh.min : 0
  const range = Math.max(Number(props.mesh.range) || 0, 0.001)
  const zScale = computeZMultiplier(props.mesh.range)

  // Center around zero plane (or median if far offset) so bed sits nicely in view
  const zOffset = Math.abs(minVal + range / 2) > 2 ? -(minVal + range / 2) : 0
  const width = 2.2
  const depth = 2.2 * (rows / cols)

  meshGroup = new THREE.Group()

  // Vertex positions + per-vertex ramp colors
  const positions = new Float32Array(rows * cols * 3)
  const colors = new Float32Array(rows * cols * 3)
  let ptr = 0
  for (let r = 0; r < rows; r++) {
    // Row 0 is front of bed (+Z in Three.js), last row is back (-Z)
    const vNorm = r / (rows - 1)
    const zCoord = (0.5 - vNorm) * depth
    for (let c = 0; c < cols; c++) {
      const uNorm = c / (cols - 1)
      const xCoord = (uNorm - 0.5) * width
      const rawZ = Number(matrix[r][c])
      const val = Number.isFinite(rawZ) ? rawZ : minVal
      const yCoord = (val + zOffset) * zScale
      positions[ptr] = xCoord
      positions[ptr + 1] = yCoord
      positions[ptr + 2] = zCoord
      const [cr, cg, cb] = sampleRamp((val - minVal) / range)
      colors[ptr] = cr
      colors[ptr + 1] = cg
      colors[ptr + 2] = cb
      ptr += 3
    }
  }

  const indices = []
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c
      const b = a + 1
      const d = (r + 1) * cols + c
      const e = d + 1
      indices.push(a, b, d, b, e, d)
    }
  }

  const surfaceGeo = new THREE.BufferGeometry()
  surfaceGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  surfaceGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  surfaceGeo.setIndex(indices)
  surfaceGeo.computeVertexNormals()

  const surfaceMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.62,
    metalness: 0.08,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  })
  meshGroup.add(new THREE.Mesh(surfaceGeo, surfaceMat))

  if (showWireframe.value) {
    const wirePositions = []
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols - 1; c++) {
        const i1 = (r * cols + c) * 3
        const i2 = (r * cols + c + 1) * 3
        wirePositions.push(
          positions[i1],
          positions[i1 + 1] + 0.002,
          positions[i1 + 2],
          positions[i2],
          positions[i2 + 1] + 0.002,
          positions[i2 + 2],
        )
      }
    }
    for (let c = 0; c < cols; c++) {
      for (let r = 0; r < rows - 1; r++) {
        const i1 = (r * cols + c) * 3
        const i2 = ((r + 1) * cols + c) * 3
        wirePositions.push(
          positions[i1],
          positions[i1 + 1] + 0.002,
          positions[i1 + 2],
          positions[i2],
          positions[i2 + 1] + 0.002,
          positions[i2 + 2],
        )
      }
    }
    const wireGeo = new THREE.BufferGeometry()
    wireGeo.setAttribute('position', new THREE.Float32BufferAttribute(wirePositions, 3))
    const wireMat = new THREE.LineBasicMaterial({ color: 0x0d1316, transparent: true, opacity: 0.55 })
    meshGroup.add(new THREE.LineSegments(wireGeo, wireMat))
  }

  // Reference zero plane border (Z = 0 mm)
  const planeY = zOffset * zScale
  const hw = width / 2
  const hd = depth / 2
  const framePts = [
    new THREE.Vector3(-hw, planeY, hd),
    new THREE.Vector3(hw, planeY, hd),
    new THREE.Vector3(hw, planeY, -hd),
    new THREE.Vector3(-hw, planeY, -hd),
    new THREE.Vector3(-hw, planeY, hd),
  ]
  const frameGeo = new THREE.BufferGeometry().setFromPoints(framePts)
  const frameMat = new THREE.LineBasicMaterial({ color: 0x5f757e, transparent: true, opacity: 0.75 })
  meshGroup.add(new THREE.Line(frameGeo, frameMat))

  // Front-left origin accent ticks (X = lime, Y = cyan)
  const axisGeoX = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(-hw, planeY + 0.004, hd + 0.06),
    new THREE.Vector3(-hw + 0.45, planeY + 0.004, hd + 0.06),
  ])
  meshGroup.add(new THREE.Line(axisGeoX, new THREE.LineBasicMaterial({ color: 0xc5f76b })))
  const axisGeoY = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(-hw - 0.06, planeY + 0.004, hd),
    new THREE.Vector3(-hw - 0.06, planeY + 0.004, hd - 0.45),
  ])
  meshGroup.add(new THREE.Line(axisGeoY, new THREE.LineBasicMaterial({ color: 0x6ed5e7 })))

  scene.add(meshGroup)
  invalidate()
}

function invalidate() {
  if (document.hidden || !renderer || !scene || !camera || !controls) return
  needsRender = true
  if (rafId == null) {
    rafId = requestAnimationFrame(renderFrame)
  }
}

function renderFrame() {
  rafId = null
  if (document.hidden || !controls || !renderer || !scene || !camera) return
  const moved = controls.update()
  if (moved || needsRender) {
    renderer.render(scene, camera)
    needsRender = false
  }
  if (moved || isInteracting) {
    rafId = requestAnimationFrame(renderFrame)
  }
}

function resetCamera() {
  if (!camera || !controls) return
  camera.position.set(2.15, 1.85, 2.35)
  controls.target.set(0, 0, 0)
  controls.update()
  invalidate()
}

function onVisibilityChange() {
  if (document.hidden) {
    if (rafId != null) {
      cancelAnimationFrame(rafId)
      rafId = null
    }
  } else {
    invalidate()
  }
}

function onContextLost(event) {
  event.preventDefault()
  if (rafId != null) {
    cancelAnimationFrame(rafId)
    rafId = null
  }
  webglError.value = 'WebGL-Kontext verloren — Ansicht neu laden.'
}

function onContextRestored() {
  webglError.value = ''
  rebuildMesh()
}

function onControlStart() {
  isInteracting = true
  invalidate()
}

function onControlEnd() {
  isInteracting = false
  invalidate()
}

onMounted(() => {
  const host = containerEl.value
  if (!host) return
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    const w = Math.max(240, host.clientWidth || 420)
    const h = Math.max(220, host.clientHeight || 280)
    renderer.setSize(w, h)
    canvasEl = renderer.domElement
    canvasEl.addEventListener('webglcontextlost', onContextLost, false)
    canvasEl.addEventListener('webglcontextrestored', onContextRestored, false)
    host.appendChild(canvasEl)

    scene = new THREE.Scene()
    camera = new THREE.PerspectiveCamera(36, w / h, 0.1, 40)
    controls = new OrbitControls(camera, canvasEl)
    controls.enableDamping = true
    controls.dampingFactor = 0.08
    controls.minDistance = 1.6
    controls.maxDistance = 8
    controls.maxPolarAngle = Math.PI * 0.48
    controls.addEventListener('start', onControlStart)
    controls.addEventListener('end', onControlEnd)
    controls.addEventListener('change', invalidate)

    const hemi = new THREE.HemisphereLight(0xf3f7f4, 0x1b262c, 1.15)
    scene.add(hemi)
    const dir = new THREE.DirectionalLight(0xffffff, 0.75)
    dir.position.set(3, 5, 4)
    scene.add(dir)

    document.addEventListener('visibilitychange', onVisibilityChange)
    resetCamera()
    rebuildMesh()

    resizeObserver = new ResizeObserver(() => {
      if (!host || !renderer || !camera) return
      const nextW = Math.max(200, host.clientWidth)
      const nextH = Math.max(200, host.clientHeight)
      camera.aspect = nextW / nextH
      camera.updateProjectionMatrix()
      renderer.setSize(nextW, nextH)
      invalidate()
    })
    resizeObserver.observe(host)
  } catch {
    webglError.value = 'WebGL ist in diesem Browser nicht verfügbar.'
  }
})

watch([() => props.mesh, scaleMode, showWireframe], () => {
  rebuildMesh()
})

onBeforeUnmount(() => {
  if (rafId != null) cancelAnimationFrame(rafId)
  rafId = null
  document.removeEventListener('visibilitychange', onVisibilityChange)
  if (canvasEl) {
    canvasEl.removeEventListener('webglcontextlost', onContextLost, false)
    canvasEl.removeEventListener('webglcontextrestored', onContextRestored, false)
  }
  resizeObserver?.disconnect()
  controls?.removeEventListener('start', onControlStart)
  controls?.removeEventListener('end', onControlEnd)
  controls?.removeEventListener('change', invalidate)
  controls?.dispose()
  if (meshGroup && scene) {
    scene.remove(meshGroup)
    disposeGroup(meshGroup)
  }
  renderer?.dispose()
  if (canvasEl?.parentNode) {
    canvasEl.parentNode.removeChild(canvasEl)
  }
  canvasEl = null
  renderer = null
  scene = null
  camera = null
  controls = null
  meshGroup = null
})
</script>

<template>
  <div class="mesh-3d-wrap">
    <div class="mesh-3d-toolbar">
      <div class="segmented" role="group" :aria-label="t('Z-Überhöhung')">
        <button
          v-for="[id, label] in [['auto', 'Auto'], ['1', '1×'], ['5', '5×'], ['15', '15×']]"
          :key="id"
          type="button"
          :aria-pressed="scaleMode === id"
          @click="scaleMode = id"
        >
          {{ label }}
        </button>
      </div>
      <div class="mesh-3d-actions">
        <button
          type="button"
          class="subtle-button"
          :class="{ active: showWireframe }"
          :aria-pressed="showWireframe"
          @click="showWireframe = !showWireframe"
        >
          <Grid3x3 :size="13" />{{ t('Gitter') }}
        </button>
        <button
          type="button"
          class="icon-button"
          :title="t('Ansicht zurücksetzen')"
          :aria-label="t('Ansicht zurücksetzen')"
          @click="resetCamera"
        >
          <RotateCcw :size="14" />
        </button>
      </div>
    </div>

    <p v-if="webglError" class="muted" style="margin: 10px 0 0">{{ t(webglError) }}</p>
    <div
      v-else
      ref="containerEl"
      class="mesh-3d-viewport"
      role="img"
      :aria-label="t('Interaktive 3D-Bett-Mesh-Ansicht')"
    />

    <div class="mesh-3d-legend" :aria-label="t('Höhenskala')">
      <span>{{ meshMinLabel }}</span>
      <span class="mesh-3d-ramp" aria-hidden="true" />
      <span v-if="meshRangeLabel" class="mesh-3d-range">{{ meshRangeLabel }}</span>
      <span>{{ meshMaxLabel }}</span>
    </div>

    <div class="mesh-heatmap-caption">
      <span>{{ t('Ziehen zum Drehen · Scrollen zum Zoomen · Rahmen = Z 0,00 mm') }}</span>
      <span>{{ mesh?.matrix?.[0]?.length ?? 0 }} × {{ mesh?.matrix?.length ?? 0 }}</span>
    </div>
  </div>
</template>
