const DEFAULT_PRESETS = {
  ABS: { bed: 110, tool: 255 },
  PLA: { bed: 60, tool: 210 },
  PETG: { bed: 80, tool: 240 },
}

const PRESET_NAMES = ['ABS', 'PLA', 'PETG']

function parseTemp(value) {
  if (value == null || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : null
}

function readMainsailValue(values, key) {
  const entry = values?.[key]
  if (!entry || entry.bool === false) return null
  return parseTemp(entry.value)
}

function findChamberKey(values) {
  if (!values || typeof values !== 'object') return null
  const keys = Object.keys(values)
  const exact = keys.find(k => /^(?:heater_generic\s+chamber|chamber|temperature_fan\s+chamber)$/i.test(k.trim()))
  if (exact) return exact
  return keys.find(k => /(?:chamber|kammer)/i.test(k) && !/sensor/i.test(k)) ?? null
}

function readMainsailChamber(values) {
  const key = findChamberKey(values)
  return key ? readMainsailValue(values, key) : null
}

function readLegacyChamber(temps) {
  const key = findChamberKey(temps)
  return key ? parseTemp(temps[key]) : null
}

function findMainsailPreset(presetsMap, material, toolCount) {
  if (!presetsMap || typeof presetsMap !== 'object') return null
  const entries = Object.values(presetsMap).filter(item => item && typeof item.name === 'string')
  const upper = material.toUpperCase()
  const exact = entries.find(item => item.name.trim().toUpperCase() === upper)
  const prefixed = exact ?? entries.find(item => item.name.trim().toUpperCase().startsWith(`${upper} `))
  if (!prefixed?.values) return null
  const bed = readMainsailValue(prefixed.values, 'heater_bed')
  const chamber = readMainsailChamber(prefixed.values)
  const fallbackTool = readMainsailValue(prefixed.values, 'extruder')
  const tools = Array.from({ length: toolCount }, (_, id) => {
    const key = id ? `extruder${id}` : 'extruder'
    if (Object.hasOwn(prefixed.values, key)) return readMainsailValue(prefixed.values, key)
    return fallbackTool
  })
  if (bed == null && chamber == null && tools.every(t => t == null)) return null
  return chamber != null ? { name: upper, bed, chamber, tools } : { name: upper, bed, tools }
}

function findLegacyPreset(legacyList, material, toolCount) {
  if (!Array.isArray(legacyList)) return null
  const upper = material.toUpperCase()
  const preset = legacyList.find(entry => entry?.name?.trim?.().toUpperCase() === upper)
  if (!preset?.temps) return null
  const bed = parseTemp(preset.temps.heater_bed)
  const chamber = readLegacyChamber(preset.temps)
  const fallbackTool = parseTemp(preset.temps.extruder)
  const tools = Array.from({ length: toolCount }, (_, id) => {
    const key = id ? `extruder${id}` : 'extruder'
    if (Object.hasOwn(preset.temps, key)) return parseTemp(preset.temps[key])
    return fallbackTool
  })
  if (bed == null && chamber == null && tools.every(t => t == null)) return null
  return chamber != null ? { name: upper, bed, chamber, tools } : { name: upper, bed, tools }
}

export function inferToolCountFromPresets(mainsail = null, legacy = null) {
  let maxIdx = -1
  const scanKeys = obj => {
    if (!obj || typeof obj !== 'object') return
    for (const key of Object.keys(obj)) {
      if (key === 'extruder') maxIdx = Math.max(maxIdx, 0)
      else {
        const m = /^extruder([1-7])$/.exec(key)
        if (m) maxIdx = Math.max(maxIdx, Number(m[1]))
      }
    }
  }
  const mainsailMap = mainsail?.presets ?? mainsail
  if (mainsailMap && typeof mainsailMap === 'object') {
    for (const entry of Object.values(mainsailMap)) {
      scanKeys(entry?.values)
    }
  }
  if (Array.isArray(legacy)) {
    for (const entry of legacy) {
      scanKeys(entry?.temps)
    }
  }
  return maxIdx >= 0 ? Math.min(8, maxIdx + 1) : null
}

function extractMainsailPreset(entry, toolCount) {
  if (!entry || typeof entry.name !== 'string' || !entry.values) return null
  const name = entry.name.trim()
  if (!name) return null
  const bed = readMainsailValue(entry.values, 'heater_bed')
  const chamber = readMainsailChamber(entry.values)
  const fallbackTool = readMainsailValue(entry.values, 'extruder')
  const tools = Array.from({ length: toolCount }, (_, id) => {
    const key = id ? `extruder${id}` : 'extruder'
    if (Object.hasOwn(entry.values, key)) return readMainsailValue(entry.values, key)
    return fallbackTool
  })
  if (bed == null && chamber == null && tools.every(t => t == null)) return null
  return chamber != null ? { name, bed, chamber, tools } : { name, bed, tools }
}

function extractLegacyPreset(entry, toolCount) {
  if (!entry || typeof entry.name !== 'string' || !entry.temps) return null
  const name = entry.name.trim()
  if (!name) return null
  const bed = parseTemp(entry.temps.heater_bed)
  const chamber = readLegacyChamber(entry.temps)
  const fallbackTool = parseTemp(entry.temps.extruder)
  const tools = Array.from({ length: toolCount }, (_, id) => {
    const key = id ? `extruder${id}` : 'extruder'
    if (Object.hasOwn(entry.temps, key)) return parseTemp(entry.temps[key])
    return fallbackTool
  })
  if (bed == null && chamber == null && tools.every(t => t == null)) return null
  return chamber != null ? { name, bed, chamber, tools } : { name, bed, tools }
}

export function normalizePresets({ mainsail = null, legacy = null, toolCount = 6 } = {}) {
  const count = Number.isInteger(toolCount) && toolCount >= 1 && toolCount <= 8 ? toolCount : 6
  const mainsailMap = mainsail?.presets ?? mainsail
  const result = PRESET_NAMES.map(name => {
    const fromMainsail = findMainsailPreset(mainsailMap, name, count)
    if (fromMainsail) return fromMainsail
    const fromLegacy = findLegacyPreset(legacy, name, count)
    if (fromLegacy) return fromLegacy
    const fallback = DEFAULT_PRESETS[name]
    return {
      name,
      bed: fallback.bed,
      tools: Array.from({ length: count }, () => fallback.tool),
    }
  })

  const seen = new Set(result.map(item => item.name.toUpperCase()))
  const isCorePrefix = upper => PRESET_NAMES.some(core => upper === core || upper.startsWith(`${core} `))

  const extras = []
  if (mainsailMap && typeof mainsailMap === 'object') {
    for (const entry of Object.values(mainsailMap)) {
      const parsed = extractMainsailPreset(entry, count)
      if (!parsed) continue
      const upper = parsed.name.toUpperCase()
      if (seen.has(upper) || isCorePrefix(upper)) continue
      seen.add(upper)
      extras.push(parsed)
    }
  }
  if (Array.isArray(legacy)) {
    for (const entry of legacy) {
      const parsed = extractLegacyPreset(entry, count)
      if (!parsed) continue
      const upper = parsed.name.toUpperCase()
      if (seen.has(upper) || isCorePrefix(upper)) continue
      seen.add(upper)
      extras.push(parsed)
    }
  }

  return [...result, ...extras].slice(0, 12)
}

export function applyMainsailPresetMutation(currentDb, payload) {
  const action = payload?.action
  if (!['upsert', 'delete'].includes(action)) {
    throw new Error('Ungültige Preset-Aktion (erlaubt: upsert oder delete).')
  }
  const existingMap =
    currentDb?.presets && typeof currentDb.presets === 'object'
      ? { ...currentDb.presets }
      : currentDb && typeof currentDb === 'object' && !Array.isArray(currentDb)
        ? { ...currentDb }
        : {}

  const name = String(payload?.name ?? '').trim()
  if (!name || name.length > 32 || /[\r\n\x00-\x1f\x7f]/.test(name)) {
    throw new Error('Preset-Name muss zwischen 1 und 32 Zeichen lang sein.')
  }
  const upper = name.toUpperCase()
  const existingKey = Object.keys(existingMap).find(
    k => typeof existingMap[k]?.name === 'string' && existingMap[k].name.trim().toUpperCase() === upper,
  )

  if (action === 'delete') {
    if (!existingKey) throw new Error('Preset wurde nicht gefunden.')
    delete existingMap[existingKey]
    return currentDb?.presets ? { ...currentDb, presets: existingMap } : { presets: existingMap }
  }

  const hasToolsArray = Array.isArray(payload?.tools)
  let parsedTools = null
  if (hasToolsArray) {
    if (payload.tools.length < 1 || payload.tools.length > 8) {
      throw new Error('Werkzeug-Preset muss zwischen 1 und 8 Einträge enthalten.')
    }
    parsedTools = payload.tools.map(raw => {
      if (raw == null || raw === '') return null
      const num = Number(raw)
      if (!Number.isInteger(num) || num < 0 || num > 360) {
        throw new Error('Extruder-Preset muss zwischen 0 und 360 °C liegen.')
      }
      return num
    })
  }
  const extruder = !hasToolsArray && payload?.extruder != null && payload.extruder !== '' ? Number(payload.extruder) : null
  const bed = payload?.bed != null && payload.bed !== '' ? Number(payload.bed) : null
  const chamber = payload?.chamber != null && payload.chamber !== '' ? Number(payload.chamber) : null
  const anyToolTemp = hasToolsArray ? parsedTools.some(v => v != null) : extruder != null
  if (!anyToolTemp && bed == null && chamber == null) {
    throw new Error('Mindestens Extruder-, Bett- oder Kammertemperatur angeben.')
  }
  if (extruder != null && (!Number.isInteger(extruder) || extruder < 0 || extruder > 360)) {
    throw new Error('Extruder-Preset muss zwischen 0 und 360 °C liegen.')
  }
  if (bed != null && (!Number.isInteger(bed) || bed < 0 || bed > 160)) {
    throw new Error('Bett-Preset muss zwischen 0 und 160 °C liegen.')
  }
  if (chamber != null && (!Number.isInteger(chamber) || chamber < 0 || chamber > 120)) {
    throw new Error('Kammer-Preset muss zwischen 0 und 120 °C liegen.')
  }

  let id = existingKey
  if (!id) {
    const baseSlug = `dockyard_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || Date.now()}`
    id = baseSlug
    let suffix = 2
    while (Object.hasOwn(existingMap, id)) {
      id = `${baseSlug}_${suffix++}`
    }
  }
  const prevValues = existingMap[id]?.values && typeof existingMap[id].values === 'object' ? { ...existingMap[id].values } : {}
  const nextValues = {
    ...prevValues,
    heater_bed: { bool: bed != null && bed > 0, type: 'heater', value: bed ?? 0 },
  }
  const toolCount = Number.isInteger(payload?.toolCount) && payload.toolCount > 1 ? Math.min(8, payload.toolCount) : 1
  if (hasToolsArray) {
    const count = Math.max(parsedTools.length, toolCount)
    for (let i = 0; i < count; i++) {
      const key = i === 0 ? 'extruder' : `extruder${i}`
      const val = i < parsedTools.length ? parsedTools[i] : null
      nextValues[key] = { bool: val != null && val > 0, type: 'heater', value: val ?? 0 }
    }
  } else {
    nextValues.extruder = { bool: extruder != null && extruder > 0, type: 'heater', value: extruder ?? 0 }
    for (let i = 1; i < 8; i++) {
      const key = `extruder${i}`
      if (i < toolCount || Object.hasOwn(prevValues, key)) {
        nextValues[key] = { bool: extruder != null && extruder > 0, type: 'heater', value: extruder ?? 0 }
      }
    }
  }
  if (payload?.chamber !== undefined) {
    const existingChamberKey = findChamberKey(prevValues)
    const trimmedChamberKey = typeof payload.chamberKey === 'string' ? payload.chamberKey.trim() : ''
    const rawKey =
      /^(?:heater_generic|temperature_fan)\s+[A-Za-z0-9_.-]{1,48}$/.test(trimmedChamberKey) &&
      !/\b(?:__proto__|constructor|prototype)\b/i.test(trimmedChamberKey)
        ? trimmedChamberKey
        : null
    const chamberKey = existingChamberKey || rawKey || 'heater_generic chamber'
    const isTempFan = /^temperature_fan\s+/i.test(chamberKey)
    nextValues[chamberKey] = {
      bool: chamber != null && chamber > 0,
      type: isTempFan ? 'temperature_fan' : 'heater',
      value: chamber ?? 0,
    }
  }
  existingMap[id] = {
    ...(existingMap[id] ?? {}),
    name,
    gcode: typeof existingMap[id]?.gcode === 'string' ? existingMap[id].gcode : '',
    values: nextValues,
  }
  return currentDb?.presets ? { ...currentDb, presets: existingMap } : { presets: existingMap }
}
