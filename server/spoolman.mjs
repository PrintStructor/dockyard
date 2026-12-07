import { ControlError } from './control.mjs'

const STATUS_TTL_MS = 15_000
const DETAIL_TTL_MS = 30_000
const UNAVAILABLE_BACKOFF_MS = 60_000

function normalizeHex(raw) {
  if (typeof raw !== 'string') return null
  const clean = raw.trim().replace(/^#/, '')
  if (/^[0-9a-f]{6}$/i.test(clean)) return `#${clean.toLowerCase()}`
  return null
}

function extractSpoolColor(filament) {
  const primary = normalizeHex(filament?.color_hex)
  if (primary) return primary
  const multi = filament?.multi_color_hexes
  if (typeof multi === 'string' && multi.trim()) {
    for (const part of multi.split(/[,;]/)) {
      const candidate = normalizeHex(part)
      if (candidate) return candidate
    }
  } else if (Array.isArray(multi)) {
    for (const part of multi) {
      const candidate = normalizeHex(part)
      if (candidate) return candidate
    }
  }
  return null
}

function roundWeight(value) {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return null
  const num = Number(value)
  if (!Number.isFinite(num) || num < 0) return null
  return Math.round(num * 10) / 10
}

function parseSpoolTemp(value) {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return null
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0 || num > 500) return null
  return Math.round(num)
}

export function normalizeSpool(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const id = Number(raw.id)
  if (!Number.isInteger(id) || id < 1) return null

  const filament = raw.filament && typeof raw.filament === 'object' ? raw.filament : {}
  const vendorName = typeof filament.vendor?.name === 'string' ? filament.vendor.name.trim().slice(0, 80) : ''
  const filamentName = typeof filament.name === 'string' ? filament.name.trim().slice(0, 120) : ''
  const material = typeof filament.material === 'string' ? filament.material.trim().slice(0, 40) : ''
  const lotNr = typeof raw.lot_nr === 'string' && raw.lot_nr.trim() ? raw.lot_nr.trim().slice(0, 60) : null

  return {
    id,
    name: filamentName || `#${id}`,
    vendor: vendorName || null,
    material: material || null,
    color: extractSpoolColor(filament),
    remainingWeight: roundWeight(raw.remaining_weight),
    initialWeight: roundWeight(raw.initial_weight),
    settingsExtruderTemp: parseSpoolTemp(filament.settings_extruder_temp),
    settingsBedTemp: parseSpoolTemp(filament.settings_bed_temp),
    lotNr,
    archived: Boolean(raw.archived),
  }
}

export function spoolToToolMaterial(spool) {
  if (!spool || typeof spool !== 'object' || !Number.isInteger(spool.id)) return null
  const displayName = spool.vendor ? `${spool.vendor} ${spool.name}` : spool.name
  return {
    type: spool.material || 'Filament',
    name: displayName.slice(0, 160),
    color: spool.color ?? null,
    source: 'Spoolman',
    spoolId: spool.id,
    remainingWeight: spool.remainingWeight ?? null,
  }
}

function emptyState() {
  return { available: false, connected: false, spoolId: null, activeSpool: null }
}

function withOptionalToolSpools(base, toolSpools) {
  return toolSpools && Object.keys(toolSpools).length > 0 ? { ...base, toolSpools } : base
}

function normalizeToolSpoolIds(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw)) {
    if (!/^[0-7]$/.test(k)) continue
    const id = Number(v)
    if (Number.isInteger(id) && id >= 1) out[Number(k)] = id
  }
  return out
}

async function fetchToolSpoolIdMap(baseUrl, fetchImpl, { strict = false } = {}) {
  try {
    const res = await fetchImpl(`${baseUrl}/server/database/item?namespace=dockyard&key=tool_spools`, {
      signal: AbortSignal.timeout(4000),
      redirect: 'error',
    })
    if (res?.status === 404) return {}
    if (!res?.ok) {
      if (strict) {
        throw new ControlError(`Aktuelle Werkzeug-Spulen konnten nicht geladen werden (HTTP ${res?.status ?? 502}).`, 502)
      }
      return null
    }
    const data = await res.json().catch(() => null)
    if (!data || typeof data !== 'object' || !Object.hasOwn(data, 'result')) {
      if (strict) {
        throw new ControlError('Ungültige Antwort der Moonraker-Datenbank — Werkzeug-Spulen wurden nicht überschrieben.', 502)
      }
      return null
    }
    return normalizeToolSpoolIds(data.result?.value)
  } catch (err) {
    if (strict) {
      if (err instanceof ControlError) throw err
      throw new ControlError('Aktuelle Werkzeug-Spulen sind gerade nicht erreichbar.', 502)
    }
    return null
  }
}

async function fetchSpoolById(baseUrl, spoolId, fetchImpl) {
  const response = await fetchImpl(`${baseUrl}/server/spoolman/proxy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ request_method: 'GET', path: `/v1/spool/${spoolId}` }),
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  })
  if (response?.status === 404) return { notFound: true, spool: null }
  if (!response?.ok) return { notFound: false, spool: null }
  const data = await response.json().catch(() => null)
  const spool = normalizeSpool(data?.result ?? data)
  return { notFound: false, spool }
}

export function createSpoolmanReader(printerOrGetter, fetchImpl = fetch, onUpdate = null) {
  const resolvePrinter = () => (typeof printerOrGetter === 'function' ? printerOrGetter() : printerOrGetter)
  let state = emptyState()
  let signature = JSON.stringify(state)
  let nextPollAt = 0
  let detailFetchedAt = 0
  let detailSpoolId = null
  let toolDetailFetchedAt = 0
  let toolSpoolCache = new Map()
  let pending = false
  let version = 0

  function apply(next) {
    state = next
    const nextSig = JSON.stringify(next)
    if (nextSig !== signature) {
      signature = nextSig
      onUpdate?.()
    }
  }

  function reset() {
    version++
    pending = false
    nextPollAt = 0
    detailFetchedAt = 0
    detailSpoolId = null
    toolDetailFetchedAt = 0
    toolSpoolCache = new Map()
    state = emptyState()
    signature = JSON.stringify(state)
  }

  function invalidate() {
    nextPollAt = 0
    detailFetchedAt = 0
    toolDetailFetchedAt = 0
  }

  function cacheSpool(id, detail) {
    if (id == null || !detail) return
    toolSpoolCache.delete(id)
    while (toolSpoolCache.size >= 64) {
      const oldest = toolSpoolCache.keys().next().value
      if (oldest === undefined) break
      toolSpoolCache.delete(oldest)
    }
    toolSpoolCache.set(id, detail)
  }

  function setActive({ spoolId = null, activeSpool = null } = {}) {
    version++
    pending = false
    const now = Date.now()
    detailSpoolId = spoolId
    detailFetchedAt = spoolId != null ? now : 0
    nextPollAt = now + STATUS_TTL_MS
    if (spoolId != null && activeSpool) cacheSpool(spoolId, activeSpool)
    apply(
      withOptionalToolSpools(
        {
          available: true,
          connected: true,
          spoolId,
          activeSpool,
        },
        state.toolSpools,
      ),
    )
  }

  function setToolSpool({ tool, spoolId = null, spool = null, syncGlobal = false } = {}) {
    if (!Number.isInteger(tool) || tool < 0 || tool > 7) return
    version++
    pending = false
    const now = Date.now()
    const nextMap = { ...(state.toolSpools ?? {}) }
    if (spoolId != null && spool) {
      cacheSpool(spoolId, spool)
      nextMap[tool] = spool
    } else {
      delete nextMap[tool]
    }
    toolDetailFetchedAt = now
    nextPollAt = now + STATUS_TTL_MS
    const nextState = withOptionalToolSpools(
      {
        available: true,
        connected: true,
        spoolId: syncGlobal ? spoolId : state.spoolId,
        activeSpool: syncGlobal ? spool : state.activeSpool,
      },
      nextMap,
    )
    if (syncGlobal) {
      detailSpoolId = spoolId
      detailFetchedAt = spoolId != null ? now : 0
    }
    apply(nextState)
  }

  async function resolveToolSpools(base, idMap, now, requestVersion) {
    const entries = Object.entries(idMap)
    if (!entries.length) return {}
    const needsRefresh = now - toolDetailFetchedAt >= DETAIL_TTL_MS
    const uniqueIds = [...new Set(entries.map(([, id]) => id))]
    const toFetch = uniqueIds.filter(id => needsRefresh || !toolSpoolCache.has(id))
    if (toFetch.length > 0) {
      await Promise.all(
        toFetch.map(async id => {
          const res = await fetchSpoolById(base, id, fetchImpl).catch(() => ({ notFound: false, spool: null }))
          if (res?.spool) {
            cacheSpool(id, res.spool)
          } else if (res?.notFound) {
            toolSpoolCache.delete(id)
          }
        }),
      )
      if (requestVersion !== version) return null
      toolDetailFetchedAt = Date.now()
    }
    const resolved = {}
    for (const [toolKey, id] of entries) {
      const detail = toolSpoolCache.get(id)
      if (detail) resolved[Number(toolKey)] = detail
    }
    return resolved
  }

  async function poll(requestVersion) {
    const base = resolvePrinter()
    const now = Date.now()
    try {
      const statusRes = await fetchImpl(`${base}/server/spoolman/status`, {
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      })
      if (requestVersion !== version) return
      if (statusRes.status === 404 || statusRes.status === 400 || statusRes.status === 501) {
        nextPollAt = now + UNAVAILABLE_BACKOFF_MS
        detailSpoolId = null
        detailFetchedAt = 0
        apply(emptyState())
        return
      }
      if (!statusRes.ok) {
        nextPollAt = now + STATUS_TTL_MS
        apply({ available: state.available, connected: false, spoolId: null, activeSpool: null })
        return
      }
      const data = await statusRes.json().catch(() => null)
      const result = data?.result ?? {}
      const connected = Boolean(result.spoolman_connected)
      const rawId = result.spool_id
      const spoolId = Number.isInteger(rawId) && rawId > 0 ? rawId : null

      if (!connected) {
        nextPollAt = now + STATUS_TTL_MS
        detailSpoolId = null
        detailFetchedAt = 0
        apply({ available: true, connected: false, spoolId: null, activeSpool: null })
        return
      }

      const idMap = await fetchToolSpoolIdMap(base, fetchImpl, { strict: false })
      if (requestVersion !== version) return

      let activeSpool = null
      if (spoolId != null) {
        activeSpool = state.activeSpool
        const needsDetail = detailSpoolId !== spoolId || now - detailFetchedAt >= DETAIL_TTL_MS || !activeSpool
        if (needsDetail) {
          const fetched = await fetchSpoolById(base, spoolId, fetchImpl)
          if (requestVersion !== version) return
          if (fetched.spool) activeSpool = fetched.spool
          else if (fetched.notFound || detailSpoolId !== spoolId) activeSpool = null
          detailSpoolId = spoolId
          detailFetchedAt = Date.now()
        }
        if (activeSpool) cacheSpool(spoolId, activeSpool)
      } else {
        detailSpoolId = null
        detailFetchedAt = 0
      }

      const toolSpools =
        idMap === null ? (state.toolSpools ?? {}) : await resolveToolSpools(base, idMap, now, requestVersion)
      if (toolSpools === null || requestVersion !== version) return

      nextPollAt = Date.now() + STATUS_TTL_MS
      apply(withOptionalToolSpools({ available: true, connected: true, spoolId, activeSpool }, toolSpools))
    } catch {
      if (requestVersion !== version) return
      nextPollAt = Date.now() + STATUS_TTL_MS
    } finally {
      if (requestVersion === version) pending = false
    }
  }

  function read() {
    const now = Date.now()
    if (!pending && now >= nextPollAt) {
      pending = true
      const reqVersion = version
      void poll(reqVersion)
    }
    return state
  }

  return { read, invalidate, setActive, setToolSpool, reset }
}

export async function fetchSpoolmanList(printerUrl, fetchImpl = fetch) {
  const statusRes = await fetchImpl(`${printerUrl}/server/spoolman/status`, {
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  })
  if (statusRes.status === 404 || statusRes.status === 400 || statusRes.status === 501) {
    throw new ControlError('Spoolman ist auf diesem Drucker in Moonraker nicht konfiguriert.', 404)
  }
  if (!statusRes.ok) {
    throw new ControlError(`Spoolman-Status konnte nicht geladen werden (HTTP ${statusRes.status}).`, 502)
  }
  const statusData = await statusRes.json().catch(() => ({}))
  const connected = Boolean(statusData?.result?.spoolman_connected)
  const rawActiveId = statusData?.result?.spool_id
  const activeSpoolId = Number.isInteger(rawActiveId) && rawActiveId > 0 ? rawActiveId : null

  if (!connected) {
    throw new ControlError('Spoolman-Server ist derzeit nicht mit Moonraker verbunden.', 503)
  }

  const proxyRes = await fetchImpl(`${printerUrl}/server/spoolman/proxy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      request_method: 'GET',
      path: '/v1/spool',
      query: 'allow_archived=false',
    }),
    signal: AbortSignal.timeout(6000),
    redirect: 'error',
  })
  if (!proxyRes.ok) {
    throw new ControlError(`Spoolman-Spulenliste konnte nicht geladen werden (HTTP ${proxyRes.status}).`, 502)
  }
  const proxyData = await proxyRes.json().catch(() => ({}))
  const rawList = Array.isArray(proxyData?.result) ? proxyData.result : Array.isArray(proxyData) ? proxyData : []
  const spools = rawList
    .map(normalizeSpool)
    .filter(spool => spool && !spool.archived)
    .sort((a, b) => {
      if (a.id === activeSpoolId) return -1
      if (b.id === activeSpoolId) return 1
      const keyA = `${a.vendor ?? ''}|${a.material ?? ''}|${a.name}`.toLowerCase()
      const keyB = `${b.vendor ?? ''}|${b.material ?? ''}|${b.name}`.toLowerCase()
      return keyA.localeCompare(keyB) || a.id - b.id
    })

  return {
    available: true,
    connected: true,
    activeSpoolId,
    spools,
  }
}

export async function setActiveSpoolmanSpool(printerUrl, spoolId, fetchImpl = fetch) {
  let cleanId = null
  if (spoolId !== null && spoolId !== undefined && spoolId !== '') {
    const parsed = Number(spoolId)
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new ControlError('Ungültige Spulen-ID (positive Ganzzahl oder null erwartet).', 400)
    }
    cleanId = parsed
  }

  const response = await fetchImpl(`${printerUrl}/server/spoolman/spool_id`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ spool_id: cleanId }),
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  })
  if (response.status === 404 || response.status === 400 || response.status === 501) {
    throw new ControlError('Spoolman ist auf diesem Drucker in Moonraker nicht konfiguriert.', 404)
  }
  if (!response.ok) {
    throw new ControlError(`Aktive Spule konnte nicht gesetzt werden (HTTP ${response.status}).`, 502)
  }

  const activeSpool = cleanId != null ? (await fetchSpoolById(printerUrl, cleanId, fetchImpl)).spool : null
  return { spoolId: cleanId, activeSpool }
}

export async function setToolSpoolmanSpool(
  printerUrl,
  toolId,
  spoolId,
  fetchImpl = fetch,
  { syncGlobal = false } = {},
) {
  const tool = Number(toolId)
  if (!Number.isInteger(tool) || tool < 0 || tool > 7) {
    throw new ControlError('Ungültiges Werkzeug (0–7 erwartet).', 400)
  }
  let cleanId = null
  if (spoolId !== null && spoolId !== undefined && spoolId !== '') {
    const parsed = Number(spoolId)
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new ControlError('Ungültige Spulen-ID (positive Ganzzahl oder null erwartet).', 400)
    }
    cleanId = parsed
  }

  const currentMap = await fetchToolSpoolIdMap(printerUrl, fetchImpl, { strict: true })
  const nextMap = { ...currentMap }
  if (cleanId != null) nextMap[tool] = cleanId
  else delete nextMap[tool]

  const saveRes = await fetchImpl(`${printerUrl}/server/database/item`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ namespace: 'dockyard', key: 'tool_spools', value: nextMap }),
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  })
  if (!saveRes?.ok) {
    throw new ControlError(`Werkzeug-Spule konnte nicht gespeichert werden (HTTP ${saveRes?.status ?? 502}).`, 502)
  }

  let spool = null
  if (syncGlobal) {
    try {
      const synced = await setActiveSpoolmanSpool(printerUrl, cleanId, fetchImpl)
      spool = synced.activeSpool
    } catch {
      spool = cleanId != null ? (await fetchSpoolById(printerUrl, cleanId, fetchImpl)).spool : null
    }
  } else {
    spool = cleanId != null ? (await fetchSpoolById(printerUrl, cleanId, fetchImpl)).spool : null
  }
  return { tool, spoolId: cleanId, spool, syncGlobal }
}
