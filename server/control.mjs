import { auxCapabilities, auxCommand, auxActions } from './aux-controls.mjs'
import { toolCapabilities, toolActionCommand, toolActions } from './tool-actions.mjs'
import {
  printControlActions,
  printControlActionKeys,
  printControlCapabilities,
  printControlCommand,
} from './print-controls.mjs'
import {
  calibrationActions,
  calibrationActionKeys,
  calibrationCapabilities,
  calibrationCommand,
} from './calibration.mjs'
import { canHomeBeforeInitialization, detectToolCount, extractBedSize } from './status.mjs'
import { getEffectiveAllowedOrigins, isLanOriginAllowed, isPrivateLanHostname } from './settings.mjs'

export class ControlError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

const fail = (message, status = 400) => {
  throw new ControlError(message, status)
}

const finite = value => typeof value === 'number' && Number.isFinite(value)

export function findChamberController(raw = {}, config = null) {
  const cfg = config ?? raw.configfile?.settings ?? raw.configfile?.config ?? {}
  // Prefer runtime `raw` keys before lowercased `cfg` keys so case-sensitive Klipper object names
  // (e.g. `heater_generic Chamber`) preserve their exact casing for G-code commands.
  const keys = new Set([...Object.keys(raw), ...Object.keys(cfg)])
  // Prefer an explicit heater_generic chamber heater first
  for (const key of keys) {
    const m = /^heater_generic\s+([A-Za-z0-9_-]+)$/i.exec(key)
    if (!m || !/(?:chamber|kammer)/i.test(m[1])) continue
    const cfgEntry = cfg[key.toLowerCase()] ?? cfg[key]
    if (cfgEntry == null && raw[key] == null) continue
    const maxRaw = Number(cfgEntry?.max_temp)
    const maxTemp = Number.isFinite(maxRaw) ? Math.max(0, Math.floor(maxRaw - 5)) : 80
    return { kind: 'heater_generic', name: m[1], key: `heater_generic ${m[1]}`, maxTemp }
  }
  // Fallback to a controllable temperature_fan chamber exhaust/heater controller
  for (const key of keys) {
    const m = /^temperature_fan\s+([A-Za-z0-9_.-]+)$/i.exec(key)
    if (!m || !/(?:chamber|kammer)/i.test(m[1])) continue
    const cfgEntry = cfg[key.toLowerCase()] ?? cfg[key]
    if (cfgEntry == null && raw[key] == null) continue
    const maxRaw = Number(cfgEntry?.max_temp ?? 80)
    const maxTemp = Number.isFinite(maxRaw) ? Math.max(0, Math.floor(maxRaw)) : 80
    return { kind: 'temperature_fan', name: m[1], key: `temperature_fan ${m[1]}`, maxTemp }
  }
  return null
}

export function capabilities(raw) {
  const config = raw.configfile?.settings ?? raw.configfile?.config ?? {}
  const isToolchanger = Boolean(raw.toolchanger || config.toolchanger)
  const toolCount = detectToolCount(raw, config)
  const limit = name =>
    Number.isFinite(Number(config[name]?.max_temp)) ? Math.max(0, Number(config[name].max_temp) - 5) : null
  const qgl = !!config['quad_gantry_level']
  const zTilt = !!config['z_tilt']
  const chamberHeater = findChamberController(raw, config)
  const extrudeLimit = name => {
    const rawMax = Number(config[name]?.max_extrude_only_distance)
    return Number.isFinite(rawMax) && rawMax > 0 ? Math.min(150, Math.floor(rawMax)) : 50
  }

  return {
    isToolchanger,
    toolCount,
    bedMax: limit('heater_bed'),
    chamberHeater,
    toolMax: Array.from({ length: toolCount }, (_, i) => limit(i ? `extruder${i}` : 'extruder')),
    maxExtrudeOnlyDistance: extrudeLimit('extruder'),
    toolMaxExtrudeOnlyDistance: Array.from({ length: toolCount }, (_, i) =>
      extrudeLimit(i ? `extruder${i}` : 'extruder'),
    ),
    qgl,
    zTilt,
    leveling: qgl ? 'qgl' : zTilt ? 'z_tilt' : null,
    bedSize: extractBedSize(raw, config),
    mesh: !!config['bed_mesh'],
    ...toolCapabilities(config, raw),
    ...auxCapabilities(config),
    ...printControlCapabilities(config, raw),
    ...calibrationCapabilities(config),
  }
}

export function commandFor(input, raw) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Ungültiger Befehl.')
  const { action } = input
  const permitted = [
    'home',
    'jog',
    'move_to',
    'extrude',
    'filament_sensor',
    'temperature',
    'temperature_all',
    'temperature_fan',
    'output_pin',
    'set_led',
    'macro',
    'save_config',
    'preheat',
    'heaters_off',
    'qgl',
    'z_tilt',
    'mesh',
    'motors_off',
    'emergency_stop',
    'console',
    'fan',
    ...toolActions,
    ...auxActions,
    ...printControlActions,
    ...calibrationActions,
  ]
  if (!permitted.includes(action)) fail('Diese Aktion ist nicht verfügbar.')

  const toolKeys = ['action', ...(action.endsWith('_all') ? [] : ['tool'])]
  const keys = toolActions.includes(action)
    ? toolKeys
    : ({
        home: ['action', 'axis'],
        jog: ['action', 'axis', 'distance'],
        move_to: ['action', 'axis', 'target'],
        extrude: ['action', 'distance', 'speed', 'tool'],
        filament_sensor: ['action', 'sensor', 'enabled'],
        temperature: ['action', 'heater', 'target'],
        temperature_all: ['action', 'target'],
        temperature_fan: ['action', 'fan', 'target'],
        output_pin: ['action', 'pin', 'value'],
        set_led: ['action', 'led', 'red', 'green', 'blue', 'white'],
        macro: ['action', 'name', 'params'],
        save_config: ['action'],
        preheat: ['action', 'extruder', 'bed', 'tool', 'allTools', 'tools', 'chamber'],
        led: ['action', 'profile'],
        fan: ['action', 'fan', 'percent'],
        console: ['action', 'script'],
        ...printControlActionKeys,
        ...calibrationActionKeys,
      }[action] ?? ['action'])
  if (Object.keys(input).some(key => !keys.includes(key))) fail('Unbekannte Befehlsparameter.')

  if (action === 'emergency_stop') {
    return { endpoint: '/printer/emergency_stop', body: {}, label: 'Not-Aus' }
  }
  if (raw?.webhooks?.state !== 'ready') fail('Klipper ist nicht bereit.', 409)

  if (action === 'console') {
    if (
      typeof input.script !== 'string' ||
      !input.script.trim() ||
      input.script.length > 500 ||
      /[\r\n\x00-\x1f\x7f]/.test(input.script)
    ) {
      fail('Bitte einen einzelnen Befehl mit höchstens 500 Zeichen eingeben.')
    }
    return {
      endpoint: '/printer/gcode/script',
      body: { script: input.script.trim() },
      label: 'Konsolenbefehl',
    }
  }

  if (auxActions.includes(action)) return auxCommand(input, raw, capabilities(raw))

  const printState = raw.print_stats?.state
  if (!['standby', 'printing', 'paused', 'complete', 'cancelled', 'error'].includes(printState)) {
    fail('Druckstatus ist unbekannt.', 409)
  }

  if (toolActions.includes(action)) return toolActionCommand(input, raw, capabilities(raw))
  if (printControlActions.includes(action)) return printControlCommand(input, raw, capabilities(raw))
  if (calibrationActions.includes(action)) return calibrationCommand(input, raw, capabilities(raw))

  if (action === 'save_config') {
    if (['printing', 'paused'].includes(printState)) {
      fail('SAVE_CONFIG ist während eines aktiven oder pausierten Drucks gesperrt.', 409)
    }
    if (raw.idle_timeout?.state === 'Printing') {
      fail('Der Drucker führt bereits eine Bewegung oder einen Befehl aus.', 409)
    }
    return {
      endpoint: '/printer/gcode/script',
      body: { script: 'SAVE_CONFIG' },
      label: 'Konfiguration speichern (SAVE_CONFIG)',
      async: true,
      restartsKlipper: true,
      timeoutMs: 60_000,
    }
  }

  if (action === 'temperature_fan') {
    if (
      typeof input.fan !== 'string' ||
      !/^[A-Za-z0-9_.-]{1,80}$/.test(input.fan) ||
      !finite(input.target) ||
      !Number.isInteger(input.target)
    ) {
      fail('Ungültiger Temperaturlüfter oder Zieltemperatur.')
    }
    const cfg = raw.configfile?.settings ?? raw.configfile?.config ?? {}
    const fanKey = `temperature_fan ${input.fan}`
    const fanCfg = cfg[fanKey.toLowerCase()] ?? cfg[fanKey]
    if (!raw[fanKey] && !fanCfg) {
      fail('Temperaturlüfter ist auf diesem Drucker nicht konfiguriert.', 409)
    }
    const maxRaw = Number(fanCfg?.max_temp ?? 100)
    const max = Number.isFinite(maxRaw) ? Math.max(0, Math.floor(maxRaw)) : 100
    if (input.target < 0 || input.target > max) {
      fail(`Zieltemperatur muss zwischen 0 und ${max} °C liegen.`)
    }
    return {
      endpoint: '/printer/gcode/script',
      body: { script: `SET_TEMPERATURE_FAN_TARGET TEMPERATURE_FAN=${input.fan} TARGET=${input.target}` },
      label: `${input.fan} Ziel ${input.target} °C`,
    }
  }

  if (action === 'output_pin') {
    if (typeof input.pin !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(input.pin) || !finite(input.value)) {
      fail('Ungültiger Ausgang oder Zielwert.')
    }
    const cfg = raw.configfile?.settings ?? raw.configfile?.config ?? {}
    const pinKey = `output_pin ${input.pin}`
    const pinCfg = cfg[pinKey.toLowerCase()] ?? cfg[pinKey]
    if (!raw[pinKey] && !pinCfg) {
      fail('Ausgang (output_pin) ist auf diesem Drucker nicht konfiguriert.', 409)
    }
    const scaleRaw = Number(pinCfg?.scale ?? 1)
    const scale = Number.isFinite(scaleRaw) && scaleRaw > 0 ? scaleRaw : 1
    const isPwm = pinCfg?.pwm === true || String(pinCfg?.pwm).toLowerCase() === 'true'
    if (input.value < 0 || input.value > scale) {
      fail(`Wert muss zwischen 0 und ${scale} liegen.`)
    }
    if (!isPwm && input.value !== 0 && Math.abs(input.value - scale) > 1e-6) {
      fail(`Digitaler Ausgang erlaubt nur 0 oder ${scale}.`)
    }
    const formatted = Number(input.value.toFixed(3))
    return {
      endpoint: '/printer/gcode/script',
      body: { script: `SET_PIN PIN=${input.pin} VALUE=${formatted}` },
      label: `${input.pin} auf ${formatted}`,
    }
  }

  if (action === 'set_led') {
    if (typeof input.led !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(input.led)) {
      fail('Ungültiger LED-Name.')
    }
    const cfg = raw.configfile?.settings ?? raw.configfile?.config ?? {}
    const neoKey = `neopixel ${input.led}`
    const ledKey = `led ${input.led}`
    const exists = Boolean(
      raw[neoKey] || raw[ledKey] || cfg[neoKey.toLowerCase()] || cfg[ledKey.toLowerCase()],
    )
    if (!exists) fail('LED / Neopixel ist auf diesem Drucker nicht konfiguriert.', 409)
    const chan = (val, name) => {
      if (val === undefined) return null
      if (!finite(val) || val < 0 || val > 1) fail(`${name}-Wert muss zwischen 0 und 1 liegen.`)
      return Number(val.toFixed(3))
    }
    const r = chan(input.red, 'Rot')
    const g = chan(input.green, 'Grün')
    const b = chan(input.blue, 'Blau')
    const w = chan(input.white, 'Weiß')
    if (r == null && g == null && b == null && w == null) {
      fail('Mindestens einen Farbkanal angeben.')
    }
    const parts = [`LED=${input.led}`]
    if (r != null) parts.push(`RED=${r}`)
    if (g != null) parts.push(`GREEN=${g}`)
    if (b != null) parts.push(`BLUE=${b}`)
    if (w != null) parts.push(`WHITE=${w}`)
    parts.push('SYNC=0', 'TRANSMIT=1')
    return {
      endpoint: '/printer/gcode/script',
      body: { script: `SET_LED ${parts.join(' ')}` },
      label: `LED ${input.led} aktualisiert`,
    }
  }

  if (action === 'macro') {
    if (raw['gcode_macro LOAD_WATCH']?.active === 1) {
      fail('Einlegehilfe ist scharf. Zuerst mit Fertig beenden.', 409)
    }
    if (printState === 'printing') {
      fail('Makros sind während eines aktiven Drucks gesperrt.', 409)
    }
    if (raw.idle_timeout?.state === 'Printing') {
      fail('Der Drucker führt bereits eine Bewegung oder einen Befehl aus.', 409)
    }
    if (typeof input.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(input.name)) {
      fail('Ungültiger Makroname.')
    }
    const cfg = raw.configfile?.settings ?? raw.configfile?.config ?? {}
    const macroKey = `gcode_macro ${input.name.toLowerCase()}`
    const matchedKey = Object.keys(cfg).find(k => k.toLowerCase() === macroKey)
    if (!matchedKey) {
      fail(`Makro ${input.name} ist auf diesem Drucker nicht konfiguriert.`, 409)
    }
    const macroUpper = input.name.toUpperCase()
    const macroGcode = String(cfg[matchedKey]?.gcode ?? '')
    const isRecoveryMacro = /^(?:INITIALIZE_TOOLCHANGER|STOP_CRASH_DETECTION|CANCEL_PRINT)$/i.test(macroUpper)
    if (printState === 'paused' && macroUpper !== 'CANCEL_PRINT') {
      const dangerousPausedName =
        /^(?:G28|G32|CG28|M84|M18|DISABLE_MOTORS|SET_STEPPER_ENABLE|SAVE_CONFIG|FIRMWARE_RESTART|RESTART|QUAD_GANTRY_LEVEL|FINE_QUAD_GANTRY_LEVEL|Z_TILT_ADJUST|BED_MESH_CALIBRATE|PRINT_START|START_PRINT|PRINT_END|END_PRINT|PARK_TOOLHEAD|PICKUP_TOOL|SELECT_TOOL|UNSELECT_TOOL|CHANGE_TOOL|LOAD_FILAMENT|UNLOAD_FILAMENT|CLEAN_NOZZLE|PURGE_NOZZLE|LOAD_WATCH|T[0-7]|HOME_.*|NUDGE_.*|BEACON_CALIBRATE.*|BEACON_AUTO_CALIBRATE.*|BEACON_POKE.*|BEACON_MEASURE.*|SHAPER_CALIBRATE.*|AXES_SHAPER.*|COMPARE_BELTS.*|CREATE_VIBRATIONS.*|BED_SCREWS_ADJUST|SCREWS_TILT_CALCULATE|PROBE_CALIBRATE|Z_ENDSTOP_CALIBRATE|TEST_SPEED|PID_CALIBRATE.*)$/i.test(
          macroUpper,
        )
      const dangerousPausedBody =
        /\b(?:G28|G32|CG28|M84|M18|DISABLE_MOTORS|SET_STEPPER_ENABLE|SAVE_CONFIG|FIRMWARE_RESTART|RESTART|QUAD_GANTRY_LEVEL|Z_TILT_ADJUST|BED_MESH_CALIBRATE|PID_CALIBRATE|SHAPER_CALIBRATE|PARK_TOOLHEAD|PICKUP_TOOL|SELECT_TOOL|UNSELECT_TOOL|CHANGE_TOOL|T[0-7]|_GOTO_PURGE_POS|CLEAN_NOZZLE|PURGE_NOZZLE|BEACON_AUTO_CALIBRATE)\b/i.test(
          macroGcode,
        )
      if (dangerousPausedName || dangerousPausedBody) {
        fail(`Makro ${macroUpper} (Homing/Leveling/Start/Neustart) ist während einer Druckpause gesperrt.`, 409)
      }
    }
    const tcMacro = raw.toolchanger
    if (tcMacro) {
      const tcMacroCount = detectToolCount(raw)
      const conflict =
        Array.from({ length: tcMacroCount }, (_, id) => raw[`tool T${id}`]?.detect_state === 1).filter(Boolean).length > 1
      if (conflict && !/^(?:STOP_CRASH_DETECTION|CANCEL_PRINT)$/i.test(macroUpper)) {
        fail('Mehrere Werkzeuge melden eine Verbindung. Erkennung prüfen.', 409)
      }
      if (tcMacro.status === 'changing' && !/^(?:STOP_CRASH_DETECTION|CANCEL_PRINT)$/i.test(macroUpper)) {
        fail('Werkzeugwechsel läuft gerade. Bitte warten.', 409)
      }
      if (macroUpper === 'INITIALIZE_TOOLCHANGER' && printState === 'paused' && tcMacro.status !== 'error') {
        fail('INITIALIZE_TOOLCHANGER ist während einer Druckpause nur im Toolchanger-Fehlerzustand erlaubt.', 409)
      }
      if (!isRecoveryMacro) {
        if (tcMacro.status === 'error') {
          fail('Toolchanger ist im Fehlerzustand. Zuerst initialisieren oder Fehler beheben.', 409)
        }
        if (tcMacro.has_detection && tcMacro.tool_number !== tcMacro.detected_tool_number) {
          fail('Werkzeugerkennung stimmt nicht mit dem aktiven Werkzeug überein.', 409)
        }
        const emptyShuttleMacro = !(Number.isInteger(tcMacro.tool_number) && tcMacro.tool_number >= 0)
        if (
          emptyShuttleMacro &&
          (/^(?:G32|CG28|QUAD_GANTRY_LEVEL|FINE_QUAD_GANTRY_LEVEL|Z_TILT_ADJUST|BED_MESH_CALIBRATE)$/i.test(macroUpper) ||
            /\b(?:G32|QUAD_GANTRY_LEVEL|Z_TILT_ADJUST|BED_MESH_CALIBRATE)\b/i.test(macroGcode))
        ) {
          fail('Kein Werkzeug aufgenommen. Für Leveling/Bettvermessung muss ein Werkzeug aktiv sein.', 409)
        }
      }
    }
    if (macroUpper === 'RESUME') {
      const homedMacro = raw.toolhead?.homed_axes ?? ''
      if (![...'xyz'].every(axis => homedMacro.includes(axis))) {
        fail('Achsen nicht referenziert. Druck am Gerät prüfen.', 409)
      }
      if (
        tcMacro &&
        (tcMacro.status !== 'ready' ||
          !(Number.isInteger(tcMacro.detected_tool_number) && tcMacro.detected_tool_number >= 0))
      ) {
        fail('Toolchanger und Werkzeugerkennung vor dem Fortsetzen prüfen.', 409)
      }
    }
    const paramParts = []
    if (input.params !== undefined && input.params !== null) {
      if (typeof input.params !== 'object' || Array.isArray(input.params)) {
        fail('Ungültige Makro-Parameter.')
      }
      const entries = Object.entries(input.params)
      if (entries.length > 20) fail('Zu viele Makro-Parameter.')
      for (const [rawKey, rawVal] of entries) {
        const key = String(rawKey).trim().toUpperCase()
        if (!/^[A-Za-z0-9_]{1,40}$/.test(key)) {
          fail(`Ungültiger Parametername: ${rawKey}`)
        }
        if (rawVal === undefined || rawVal === null || rawVal === '') continue
        if (!['string', 'number', 'boolean'].includes(typeof rawVal)) {
          fail(`Ungültiger Wert für Parameter ${key}.`)
        }
        const val = String(rawVal).trim()
        if (!val) continue
        if (val.length > 80 || !/^[A-Za-z0-9_.,:+\-/]+$/.test(val)) {
          fail(`Ungültiger Wert für Parameter ${key} (keine Leer- oder Sonderzeichen erlaubt).`)
        }
        paramParts.push(`${key}=${val}`)
      }
    }
    const script = paramParts.length ? `${macroUpper} ${paramParts.join(' ')}` : macroUpper
    return {
      endpoint: '/printer/gcode/script',
      body: { script },
      label: `Makro ${macroUpper}`,
      async: true,
      timeoutMs: 300_000,
    }
  }

  if (action === 'filament_sensor') {
    if (
      typeof input.sensor !== 'string' ||
      !/^[A-Za-z0-9_.-]{1,80}$/.test(input.sensor) ||
      typeof input.enabled !== 'boolean'
    ) {
      fail('Ungültiger Filamentsensor oder Schaltzustand.')
    }
    const switchKey = `filament_switch_sensor ${input.sensor}`
    const motionKey = `filament_motion_sensor ${input.sensor}`
    const cfg = raw.configfile?.settings ?? raw.configfile?.config ?? {}
    const exists = Boolean(
      raw[switchKey] ||
        raw[motionKey] ||
        cfg[switchKey.toLowerCase()] ||
        cfg[motionKey.toLowerCase()],
    )
    if (!exists) fail('Filamentsensor ist auf diesem Drucker nicht konfiguriert.', 409)
    return {
      endpoint: '/printer/gcode/script',
      body: { script: `SET_FILAMENT_SENSOR SENSOR=${input.sensor} ENABLE=${input.enabled ? 1 : 0}` },
      label: `${input.sensor} ${input.enabled ? 'aktiviert' : 'deaktiviert'}`,
    }
  }

  if (action === 'extrude') {
    if (raw['gcode_macro LOAD_WATCH']?.active === 1) {
      fail('Einlegehilfe ist scharf. Zuerst mit Fertig beenden.', 409)
    }
    if (printState === 'printing') {
      fail('Manuelles Extrudieren ist während eines laufenden Drucks gesperrt.', 409)
    }
    if (raw.idle_timeout?.state === 'Printing') {
      fail('Der Drucker führt bereits eine Bewegung oder einen Befehl aus.', 409)
    }
    const limits = capabilities(raw)
    const toolId = input.tool === undefined ? 0 : input.tool
    if (!Number.isInteger(toolId) || toolId < 0 || toolId >= limits.toolCount) {
      fail('Ungültiges Werkzeug.')
    }
    const dist = input.distance
    if (!finite(dist) || Math.abs(dist) < 0.5 || Math.abs(dist) > 150) {
      fail('Extrusionslänge muss zwischen 0,5 und 150 mm liegen.')
    }
    const maxExtrude = limits.toolMaxExtrudeOnlyDistance?.[toolId] ?? limits.maxExtrudeOnlyDistance ?? 50
    if (Math.abs(dist) > maxExtrude) {
      fail(`Extrusionslänge überschreitet max_extrude_only_distance (${maxExtrude} mm).`)
    }
    const speed = input.speed === undefined ? 5 : input.speed
    if (!finite(speed) || speed < 1 || speed > 30) {
      fail('Extrusionsgeschwindigkeit muss zwischen 1 und 30 mm/s liegen.')
    }
    const extruderKey = toolId ? `extruder${toolId}` : 'extruder'
    if (limits.isToolchanger) {
      const tcExt = raw.toolchanger
      const conflict =
        Array.from({ length: limits.toolCount }, (_, id) => raw[`tool T${id}`]?.detect_state === 1).filter(Boolean).length > 1
      if (conflict) {
        fail('Mehrere Werkzeuge melden eine Verbindung. Erkennung prüfen.', 409)
      }
      if (tcExt?.status && tcExt.status !== 'ready') {
        fail('Toolchanger ist nicht bereit. Zuerst initialisieren oder Fehler beheben.', 409)
      }
      if (tcExt?.has_detection && tcExt.tool_number !== tcExt.detected_tool_number) {
        fail('Werkzeugerkennung stimmt nicht mit dem aktiven Werkzeug überein.', 409)
      }
      if (tcExt?.tool_number !== toolId) {
        fail('Dieses Werkzeug ist nicht aufgenommen. Zum manuellen Extrudieren zuerst aufnehmen.', 409)
      }
    }
    const minTemp = limits.extrusionMin?.[toolId] ?? 170
    if (raw[extruderKey]?.can_extrude !== true) {
      fail(`Extruder zu kalt — mindestens ${minTemp} °C erforderlich.`, 409)
    }
    const distFormatted = Number(dist.toFixed(2))
    const feed = Math.round(speed * 60)
    const absLabel = Math.abs(distFormatted)
    const prevExtruder = typeof raw.toolhead?.extruder === 'string' && raw.toolhead.extruder ? raw.toolhead.extruder : null
    const needSwitch =
      limits.isToolchanger && (prevExtruder ? prevExtruder !== extruderKey : toolId > 0)
    const prefix = needSwitch ? `ACTIVATE_EXTRUDER EXTRUDER=${extruderKey}\n` : ''
    const suffix =
      needSwitch && prevExtruder && /^extruder([1-7])?$/.test(prevExtruder)
        ? `\nACTIVATE_EXTRUDER EXTRUDER=${prevExtruder}`
        : ''
    return {
      endpoint: '/printer/gcode/script',
      body: {
        script: `${prefix}SAVE_GCODE_STATE NAME=DOCKYARD_UI_EXTRUDE\nM83\nG1 E${distFormatted} F${feed}\nM400\nRESTORE_GCODE_STATE NAME=DOCKYARD_UI_EXTRUDE MOVE=0${suffix}`,
      },
      label: `${distFormatted > 0 ? 'Extrudieren' : 'Einziehen'} ${absLabel} mm`,
      async: true,
    }
  }

  if (action === 'fan') {
    const fans = capabilities(raw).fans
    if (
      !fans.some(fan => fan.name === input.fan) ||
      !Number.isInteger(input.percent) ||
      input.percent < 0 ||
      input.percent > 100
    ) {
      fail('Ungültiger Lüfter oder Prozentwert.')
    }
    const targetFan = fans.find(fan => fan.name === input.fan)
    const script =
      targetFan.kind === 'part_fan' || targetFan.name === '__part_fan__'
        ? `M106 S${Math.round((input.percent / 100) * 255)}`
        : `SET_FAN_SPEED FAN=${input.fan} SPEED=${input.percent / 100}`
    return {
      endpoint: '/printer/gcode/script',
      body: { script },
      label: `${targetFan.label} auf ${input.percent} %`,
    }
  }

  if (action === 'temperature_all') {
    if (raw['gcode_macro LOAD_WATCH']?.active === 1) {
      fail('Einlegehilfe ist scharf. Zuerst mit Fertig beenden.', 409)
    }
    const limits = capabilities(raw)
    if (limits.toolCount <= 1) {
      fail('Gemeinsames Heizen ist nur bei mehreren Werkzeugen verfügbar.', 409)
    }
    if (['printing', 'paused'].includes(printState) || raw.idle_timeout?.state === 'Printing') {
      fail('Gemeinsames Heizen ist während eines Drucks, einer Pause oder laufender Befehle gesperrt.', 409)
    }
    if (!Number.isInteger(input.target) || input.target < 0 || limits.toolMax.some(max => max == null || input.target > max)) {
      fail('Temperaturgrenzen der Werkzeuge prüfen.')
    }
    const script = Array.from(
      { length: limits.toolCount },
      (_, id) => `SET_HEATER_TEMPERATURE HEATER=${id ? `extruder${id}` : 'extruder'} TARGET=${input.target}`,
    ).join('\n')
    return {
      endpoint: '/printer/gcode/script',
      body: { script },
      label: `Alle Tools auf ${input.target} °C`,
    }
  }

  const motion = ['home', 'jog', 'move_to', 'qgl', 'z_tilt', 'mesh', 'motors_off'].includes(action)
  if (motion && raw['gcode_macro LOAD_WATCH']?.active === 1) {
    fail('Einlegehilfe ist scharf. Zuerst mit Fertig beenden.', 409)
  }
  if (motion && ['printing', 'paused'].includes(printState)) {
    fail('Bewegungen sind während eines Drucks oder einer Druckpause gesperrt.', 409)
  }
  if (motion && raw.idle_timeout?.state === 'Printing') {
    fail('Der Drucker führt bereits eine Bewegung oder einen Befehl aus.', 409)
  }

  const homed = raw.toolhead?.homed_axes ?? ''
  const requireAxes = axes => {
    if (![...axes].every(axis => homed.includes(axis))) fail(`Zuerst ${axes.toUpperCase()} homen.`, 409)
  }

  const tc = raw.toolchanger
  const tcCount = detectToolCount(raw)
  if (
    motion &&
    tc &&
    Array.from({ length: tcCount }, (_, id) => raw[`tool T${id}`]?.detect_state === 1).filter(Boolean).length > 1
  ) {
    fail('Mehrere Werkzeuge melden eine Verbindung. Erkennung prüfen.', 409)
  }
  if (
    motion &&
    tc?.status === 'error' &&
    action !== 'motors_off'
  ) {
    fail('Toolchanger ist im Fehlerzustand. Zuerst initialisieren oder Fehler beheben.', 409)
  }
  if (
    motion &&
    tc?.status === 'changing' &&
    action !== 'motors_off'
  ) {
    fail('Werkzeugwechsel läuft gerade. Bitte warten.', 409)
  }
  if (
    motion &&
    tc?.has_detection &&
    tc.tool_number !== tc.detected_tool_number &&
    !(action === 'home' && canHomeBeforeInitialization(raw))
  ) {
    fail('Werkzeugerkennung stimmt nicht mit dem aktiven Werkzeug überein.', 409)
  }
  const tcEmptyShuttle =
    Boolean(tc) &&
    !(Number.isInteger(tc.tool_number) && tc.tool_number >= 0) &&
    !(
      action === 'home' &&
      canHomeBeforeInitialization(raw) &&
      Number.isInteger(tc.detected_tool_number) &&
      tc.detected_tool_number >= 0
    )

  let script
  let label
  let asyncJob = false

  const axisCoordOffset = idx => {
    const machinePos = raw.toolhead?.position?.[idx]
    const gcodePos = raw.gcode_move?.gcode_position?.[idx]
    const homingOrigin = raw.gcode_move?.homing_origin?.[idx]
    if (finite(machinePos) && finite(gcodePos)) return machinePos - gcodePos
    return finite(homingOrigin) ? homingOrigin : 0
  }

  if (action === 'home') {
    if (!['all', 'xy', 'x', 'y', 'z'].includes(input.axis)) fail('Ungültige Homing-Achse.')
    if ((input.axis === 'all' || input.axis === 'z') && tcEmptyShuttle) {
      fail('Kein Werkzeug aufgenommen. Für Z-Homing muss ein Werkzeug aktiv sein.', 409)
    }
    if (input.axis === 'z') requireAxes('xy')
    script = input.axis === 'all' ? 'G28' : input.axis === 'xy' ? 'G28 X Y' : `G28 ${input.axis.toUpperCase()}`
    label = input.axis === 'all' ? 'Alle Achsen homen' : input.axis === 'xy' ? 'X + Y homen' : `${input.axis.toUpperCase()} homen`
    asyncJob = true
  } else if (action === 'jog') {
    if (!['x', 'y', 'z'].includes(input.axis) || !finite(input.distance) || ![0.1, 1, 10, 25, 50, 100].includes(Math.abs(input.distance))) {
      fail('Ungültiger Bewegungsschritt.')
    }
    requireAxes(input.axis)
    const i = ['x', 'y', 'z'].indexOf(input.axis)
    const position = raw.toolhead?.position?.[i]
    const min = raw.toolhead?.axis_minimum?.[i]
    const max = raw.toolhead?.axis_maximum?.[i]
    if (![position, min, max].every(finite)) fail('Achsenposition oder Verfahrgrenzen unbekannt.', 409)
    // Enforce BOTH machine Z >= 0 AND G-code Z >= 0 so positive tool/babystep Z-offsets cannot crash into PEI.
    const coordOffset = axisCoordOffset(i)
    const effectiveMin = input.axis === 'z' ? Math.max(0, min, coordOffset) : min
    if (position + input.distance < effectiveMin - 1e-6 || position + input.distance > max + 1e-6) {
      fail('Dieser Schritt überschreitet den Verfahrbereich.', 409)
    }
    const axis = input.axis.toUpperCase()
    const feed = input.axis === 'z' ? 300 : 1800
    script = `SAVE_GCODE_STATE NAME=DOCKYARD_UI_JOG\nG91\nG1 ${axis}${input.distance} F${feed}\nM400\nRESTORE_GCODE_STATE NAME=DOCKYARD_UI_JOG MOVE=0`
    label = `${axis} ${input.distance > 0 ? '+' : ''}${input.distance} mm`
  } else if (action === 'move_to') {
    if (!['x', 'y', 'z'].includes(input.axis) || !finite(input.target)) {
      fail('Ungültige Zielposition.')
    }
    requireAxes(input.axis)
    const i = ['x', 'y', 'z'].indexOf(input.axis)
    const min = raw.toolhead?.axis_minimum?.[i]
    const max = raw.toolhead?.axis_maximum?.[i]
    if (![min, max].every(finite)) fail('Achsenposition oder Verfahrgrenzen unbekannt.', 409)
    // UI displays & validates machine coordinates (toolhead.position), while G90 G1 uses G-code coordinates
    // shifted by homing_origin / tool offsets. Clamp Z to Math.max(0, min, coordOffset) so neither negative
    // nor positive Z-offsets can drive the nozzle below machine Z=0 or G-code Z=0 into the PEI bed.
    const coordOffset = axisCoordOffset(i)
    const effectiveMin = input.axis === 'z' ? Math.max(0, min, coordOffset) : min
    if (input.target < effectiveMin - 1e-6 || input.target > max + 1e-6) {
      fail('Dieser Schritt überschreitet den Verfahrbereich.', 409)
    }
    const target = Number(input.target.toFixed(3)) || 0
    if (target < effectiveMin - 1e-6 || target > max + 1e-6) {
      fail('Dieser Schritt überschreitet den Verfahrbereich.', 409)
    }
    const gcodeTarget = Number((target - coordOffset).toFixed(3)) || 0
    const axis = input.axis.toUpperCase()
    const feed = input.axis === 'z' ? 600 : 3000
    script = `SAVE_GCODE_STATE NAME=DOCKYARD_UI_MOVE\nG90\nG1 ${axis}${gcodeTarget} F${feed}\nM400\nRESTORE_GCODE_STATE NAME=DOCKYARD_UI_MOVE MOVE=0`
    label = `${axis} auf ${target} mm`
  } else if (action === 'temperature') {
    const limits = capabilities(raw)
    const cfg = raw.configfile?.settings ?? raw.configfile?.config ?? {}
    const isGeneric = typeof input.heater === 'string' && /^heater_generic [A-Za-z0-9_-]+$/.test(input.heater)
    const allowedHeaters = [
      'heater_bed',
      ...Array.from({ length: limits.toolCount }, (_, id) => (id ? `extruder${id}` : 'extruder')),
    ]
    const genericCfg = isGeneric ? (cfg[input.heater.toLowerCase()] ?? cfg[input.heater]) : null
    const genericExists = isGeneric && Boolean(raw[input.heater] || genericCfg)
    if (
      (!allowedHeaters.includes(input.heater) && !genericExists) ||
      !finite(input.target) ||
      !Number.isInteger(input.target)
    ) {
      fail('Ungültige Temperaturangabe.')
    }
    let max
    let heaterLabel
    let gcodeHeater = input.heater
    if (isGeneric) {
      const rawMax = Number(genericCfg?.max_temp)
      max = Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax) - 5) : null
      heaterLabel = input.heater.slice(15)
      // Klipper's SET_HEATER_TEMPERATURE expects the short name (e.g. HEATER=chamber_heater), not 'heater_generic chamber_heater'.
      gcodeHeater = heaterLabel
    } else {
      const i = input.heater === 'extruder' ? 0 : Number(input.heater.replace('extruder', ''))
      max = input.heater === 'heater_bed' ? limits.bedMax : limits.toolMax[i]
      heaterLabel = input.heater === 'heater_bed' ? 'Druckbett' : limits.toolCount === 1 ? 'Extruder' : `T${i}`
    }
    if (max == null) fail('Temperaturgrenze ist unbekannt.', 409)
    if (input.target < 0 || input.target > max) fail(`Zieltemperatur muss zwischen 0 und ${max} °C liegen.`)
    script = `SET_HEATER_TEMPERATURE HEATER=${gcodeHeater} TARGET=${input.target}`
    label = `${heaterLabel} auf ${input.target} °C`
  } else if (action === 'preheat') {
    if (raw['gcode_macro LOAD_WATCH']?.active === 1) {
      fail('Einlegehilfe ist scharf. Zuerst mit Fertig beenden.', 409)
    }
    if (printState === 'printing') {
      fail('Vorheiz-Presets sind während eines aktiven Drucks gesperrt.', 409)
    }
    const limits = capabilities(raw)
    const hasExtruder = input.extruder !== undefined && input.extruder !== null
    const hasTools = input.tools !== undefined && input.tools !== null
    const hasBed = input.bed !== undefined && input.bed !== null
    const hasChamber = input.chamber !== undefined && input.chamber !== null
    if (!hasExtruder && !hasTools && !hasBed && !hasChamber) fail('Mindestens eine Zieltemperatur angeben.')
    if (hasTools && (hasExtruder || input.allTools === true || input.tool !== undefined)) {
      fail('Ungültige Kombination aus Einzel- und Multi-Tool-Temperaturen.')
    }
    const allTools = input.allTools === true
    if (input.allTools !== undefined && typeof input.allTools !== 'boolean') {
      fail('Ungültiger Parameter allTools.')
    }
    if (allTools && (limits.toolCount <= 1 || printState === 'paused' || raw.idle_timeout?.state === 'Printing')) {
      fail('Gemeinsames Vorheizen aller Werkzeuge ist aktuell gesperrt.', 409)
    }
    const lines = []
    const parts = []
    if (hasTools) {
      const pairs = []
      if (Array.isArray(input.tools)) {
        input.tools.forEach((temp, idx) => {
          if (temp !== null && temp !== undefined) pairs.push([idx, temp])
        })
      } else if (typeof input.tools === 'object') {
        for (const [rawId, temp] of Object.entries(input.tools)) {
          if (temp === null || temp === undefined) continue
          if (!/^[0-7]$/.test(rawId)) fail('Ungültiges Werkzeug.')
          pairs.push([Number(rawId), temp])
        }
      } else {
        fail('Ungültige Werkzeug-Temperaturliste.')
      }
      if (!pairs.length && !hasBed && !hasChamber) fail('Mindestens eine Zieltemperatur angeben.')
      if (pairs.length > 1 && (printState === 'paused' || raw.idle_timeout?.state === 'Printing')) {
        fail('Gemeinsames Vorheizen aller Werkzeuge ist aktuell gesperrt.', 409)
      }
      for (const [toolIdx, temp] of pairs) {
        if (!Number.isInteger(toolIdx) || toolIdx < 0 || toolIdx >= limits.toolCount) {
          fail('Ungültiges Werkzeug.')
        }
        if (!finite(temp) || !Number.isInteger(temp)) fail('Ungültige Temperaturangabe.')
        const max = limits.toolMax[toolIdx]
        if (max == null) fail('Temperaturgrenze ist unbekannt.', 409)
        if (temp < 0 || temp > max) fail(`Zieltemperatur muss zwischen 0 und ${max} °C liegen.`)
        const heaterName = toolIdx ? `extruder${toolIdx}` : 'extruder'
        lines.push(`SET_HEATER_TEMPERATURE HEATER=${heaterName} TARGET=${temp}`)
        parts.push(`${limits.toolCount > 1 ? `T${toolIdx}` : 'Extruder'} ${temp} °C`)
      }
    } else if (hasExtruder) {
      if (!finite(input.extruder) || !Number.isInteger(input.extruder)) fail('Ungültige Temperaturangabe.')
      if (allTools) {
        if (input.extruder < 0 || limits.toolMax.some(max => max == null || input.extruder > max)) {
          fail('Temperaturgrenzen der Werkzeuge prüfen.')
        }
        for (let id = 0; id < limits.toolCount; id++) {
          lines.push(`SET_HEATER_TEMPERATURE HEATER=${id ? `extruder${id}` : 'extruder'} TARGET=${input.extruder}`)
        }
        parts.push(`Alle Tools ${input.extruder} °C`)
      } else {
        const toolIdx = input.tool === undefined ? 0 : input.tool
        if (!Number.isInteger(toolIdx) || toolIdx < 0 || toolIdx >= limits.toolCount) {
          fail('Ungültiges Werkzeug.')
        }
        const max = limits.toolMax[toolIdx]
        if (max == null) fail('Temperaturgrenze ist unbekannt.', 409)
        if (input.extruder < 0 || input.extruder > max) fail(`Zieltemperatur muss zwischen 0 und ${max} °C liegen.`)
        const heaterName = toolIdx ? `extruder${toolIdx}` : 'extruder'
        lines.push(`SET_HEATER_TEMPERATURE HEATER=${heaterName} TARGET=${input.extruder}`)
        parts.push(`${limits.toolCount > 1 ? `T${toolIdx}` : 'Extruder'} ${input.extruder} °C`)
      }
    }
    if (hasBed) {
      if (!finite(input.bed) || !Number.isInteger(input.bed)) fail('Ungültige Temperaturangabe.')
      const max = limits.bedMax
      if (max == null) fail('Temperaturgrenze ist unbekannt.', 409)
      if (input.bed < 0 || input.bed > max) fail(`Zieltemperatur muss zwischen 0 und ${max} °C liegen.`)
      lines.push(`SET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=${input.bed}`)
      parts.push(`Bett ${input.bed} °C`)
    }
    if (hasChamber) {
      if (!finite(input.chamber) || !Number.isInteger(input.chamber)) fail('Ungültige Temperaturangabe.')
      const chamberCtrl = limits.chamberHeater
      if (!chamberCtrl) fail('Kammerheizung ist auf diesem Drucker nicht konfiguriert.', 409)
      if (input.chamber < 0 || input.chamber > chamberCtrl.maxTemp) {
        fail(`Zieltemperatur muss zwischen 0 und ${chamberCtrl.maxTemp} °C liegen.`)
      }
      lines.push(
        chamberCtrl.kind === 'temperature_fan'
          ? `SET_TEMPERATURE_FAN_TARGET TEMPERATURE_FAN=${chamberCtrl.name} TARGET=${input.chamber}`
          : `SET_HEATER_TEMPERATURE HEATER=${chamberCtrl.name} TARGET=${input.chamber}`,
      )
      parts.push(`Kammer ${input.chamber} °C`)
    }
    script = lines.join('\n')
    label = `Vorheizen · ${parts.join(' · ')}`
  } else if (action === 'heaters_off') {
    if (printState === 'printing') {
      fail('Cooldown ist während eines laufenden Drucks gesperrt. Bei einer Druckpause ist Cooldown verfügbar.', 409)
    }
    script = 'TURN_OFF_HEATERS'
    label = 'Alle Heizungen ausschalten'
  } else if (action === 'motors_off') {
    const cfg = raw.configfile?.settings ?? raw.configfile?.config ?? {}
    script = cfg['gcode_macro disable_motors'] ? 'DISABLE_MOTORS' : 'M84'
    label = 'Motoren lösen'
  } else if (action === 'z_tilt') {
    if (tcEmptyShuttle) fail('Kein Werkzeug aufgenommen. Für Z-Tilt muss ein Werkzeug aktiv sein.', 409)
    requireAxes('xyz')
    if (!capabilities(raw).zTilt) fail('Z-Tilt ist nicht konfiguriert.', 409)
    script = 'Z_TILT_ADJUST'
    label = 'Z-Tilt ausrichten'
    asyncJob = true
  } else {
    if (tcEmptyShuttle) {
      fail('Kein Werkzeug aufgenommen. Für Leveling/Bettvermessung muss ein Werkzeug aktiv sein.', 409)
    }
    requireAxes('xyz')
    if (!capabilities(raw)[action]) fail('Diese Kalibrierung ist nicht konfiguriert.', 409)
    script = action === 'qgl' ? 'QUAD_GANTRY_LEVEL' : 'BED_MESH_CALIBRATE'
    label = action === 'qgl' ? 'Gantry ausrichten' : 'Bett vermessen'
    asyncJob = true
  }

  return {
    endpoint: '/printer/gcode/script',
    body: { script },
    label,
    ...(asyncJob ? { async: true } : {}),
  }
}

export function isOriginWriteAllowed(req, extraAllowedOrigins, options) {
  try {
    const rawOrigin = req?.headers?.origin
    const rawHost = req?.headers?.host
    if (!rawOrigin || !rawHost) return false
    const origin = new URL(rawOrigin)
    if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return false
    if (origin.host !== rawHost) return false

    const effectiveAllowed =
      extraAllowedOrigins !== undefined ? extraAllowedOrigins : getEffectiveAllowedOrigins()
    const allowLan =
      options?.allowLanOrigins !== undefined
        ? Boolean(options.allowLanOrigins)
        : extraAllowedOrigins !== undefined
          ? false
          : isLanOriginAllowed()

    const isLoopback =
      ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) && origin.protocol === 'http:'
    const isExplicitlyAllowed = Array.isArray(effectiveAllowed) && effectiveAllowed.includes(origin.origin)
    const isAllowedLan = allowLan && isPrivateLanHostname(origin.hostname)

    return isLoopback || isExplicitlyAllowed || isAllowedLan
  } catch {
    return false
  }
}

export function sameOriginRequest(req, extraAllowedOrigins, options) {
  return (
    isOriginWriteAllowed(req, extraAllowedOrigins, options) &&
    req.headers['x-cockpit-request'] === '1' &&
    req.headers['content-type']?.split(';')[0] === 'application/json'
  )
}
