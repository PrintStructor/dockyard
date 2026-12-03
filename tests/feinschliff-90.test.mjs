import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { commandFor, findChamberController } from '../server/control.mjs'
import { applyMainsailPresetMutation } from '../server/presets.mjs'
import { parseGcodeText } from '../server/gcode-mesh.mjs'
import { parseLogTail } from '../server/machine.mjs'
import { setToolSpoolmanSpool } from '../server/spoolman.mjs'
import { printControlReason } from '../src/print-control-state.mjs'
import { toolActionReason } from '../src/tool-action-state.mjs'
import { quickMotionReason, quickHomeAxisReason, quickJogReason } from '../src/aux-action-state.mjs'
import { createSettingsStore } from '../server/settings.mjs'
import { createPrinterRuntime } from '../server/printer.mjs'

function makeTcRaw(overrides = {}) {
  return {
    webhooks: { state: 'ready' },
    print_stats: { state: 'standby', filename: '' },
    idle_timeout: { state: 'Idle' },
    toolhead: {
      homed_axes: 'xyz',
      position: [150, 150, 20, 0],
      axis_minimum: [0, 0, -5, 0],
      axis_maximum: [350, 350, 330, 0],
    },
    gcode_move: {
      homing_origin: [0, 0, 0, 0],
      gcode_position: [150, 150, 20, 0],
    },
    toolchanger: {
      has_detection: true,
      tool_number: 0,
      detected_tool_number: 0,
      status: 'ready',
    },
    extruder: { temperature: 210, target: 210, power: 0.2, can_extrude: true },
    extruder1: { temperature: 25, target: 0, power: 0, can_extrude: false },
    heater_bed: { temperature: 60, target: 60, power: 0.1 },
    'tool T0': { detect_state: 1 },
    'tool T1': { detect_state: 0 },
    'gcode_macro LOAD_WATCH': { active: 0 },
    'gcode_macro _LOAD_SETTINGS': { temp_default: 220 },
    'gcode_macro _UNLOAD_SETTINGS': { temp_default: 220 },
    'filament_switch_sensor T0_filament': { enabled: true, filament_detected: true },
    'filament_switch_sensor T1_filament': { enabled: true, filament_detected: true },
    configfile: {
      save_config_pending: false,
      settings: {
        toolchanger: {},
        'tool t0': {},
        'tool t1': {},
        extruder: { max_temp: 300, min_extrude_temp: 170 },
        extruder1: { max_temp: 300, min_extrude_temp: 170 },
        heater_bed: { max_temp: 125 },
        quad_gantry_level: {},
        bed_mesh: {},
        virtual_sdcard: {},
        'gcode_macro t0': { gcode: '' },
        'gcode_macro t1': { gcode: '' },
        'gcode_macro park_toolhead': { gcode: '' },
        'gcode_macro pickup_tool': { gcode: '' },
        'gcode_macro clean_nozzle': { gcode: '' },
        'gcode_macro purge_nozzle': { gcode: '' },
        'gcode_macro load_filament': { gcode: '' },
        'gcode_macro unload_filament': { gcode: '' },
        'gcode_macro _load_settings': { gcode: '' },
        'gcode_macro _unload_settings': { gcode: '' },
        'gcode_macro _goto_purge_pos': { gcode: '' },
        'gcode_macro _purge_pos': { gcode: '' },
        'gcode_macro m600': { gcode: 'PAUSE' },
        'gcode_macro m84': { gcode: 'M84' },
        'gcode_macro disable_motors': { gcode: 'M84' },
        'gcode_macro save_config': { gcode: 'SAVE_CONFIG' },
        'gcode_macro resume': { gcode: 'BASE_RESUME' },
        'gcode_macro cancel_print': { gcode: 'M84\nPARK_TOOLHEAD' },
        'gcode_macro initialize_toolchanger': { gcode: 'INITIALIZE_TOOLCHANGER' },
        'gcode_macro helper_with_m84': { gcode: 'G90\nM84' },
      },
    },
    ...overrides,
  }
}

test('Track B: findChamberController preserves runtime casing over lowercased configfile.settings', () => {
  const raw = {
    'heater_generic Chamber': { temperature: 38, target: 50 },
    configfile: {
      settings: {
        'heater_generic chamber': { max_temp: 75 },
      },
    },
  }
  const ctrl = findChamberController(raw)
  assert.equal(ctrl?.name, 'Chamber')
  assert.equal(ctrl?.key, 'heater_generic Chamber')
  assert.equal(ctrl?.maxTemp, 70)
})

test('Track B: LOAD_WATCH blocks preheat & temperature_all; empty shuttle blocks qgl/mesh/home(z|all) but allows home(xy)', () => {
  const loadWatchRaw = makeTcRaw({ 'gcode_macro LOAD_WATCH': { active: 1 } })
  assert.throws(() => commandFor({ action: 'preheat', bed: 60 }, loadWatchRaw), /Einlegehilfe/)
  assert.throws(() => commandFor({ action: 'temperature_all', target: 150 }, loadWatchRaw), /Einlegehilfe/)

  const emptyShuttleRaw = makeTcRaw({
    toolchanger: { has_detection: true, tool_number: -1, detected_tool_number: -1, status: 'ready' },
    'tool T0': { detect_state: 0 },
  })
  assert.throws(() => commandFor({ action: 'qgl' }, emptyShuttleRaw), /Kein Werkzeug/)
  assert.throws(() => commandFor({ action: 'mesh' }, emptyShuttleRaw), /Kein Werkzeug/)
  assert.throws(() => commandFor({ action: 'home', axis: 'all' }, emptyShuttleRaw), /Kein Werkzeug/)
  assert.throws(() => commandFor({ action: 'home', axis: 'z' }, emptyShuttleRaw), /Kein Werkzeug/)
  assert.equal(commandFor({ action: 'home', axis: 'xy' }, emptyShuttleRaw).body.script, 'G28 X Y')
  assert.equal(commandFor({ action: 'home', axis: 'x' }, emptyShuttleRaw).body.script, 'G28 X')

  const changingRaw = makeTcRaw({
    toolchanger: { has_detection: true, tool_number: 0, detected_tool_number: 0, status: 'changing' },
  })
  assert.throws(() => commandFor({ action: 'home', axis: 'all' }, changingRaw), /Werkzeugwechsel/)
  assert.throws(() => commandFor({ action: 'jog', axis: 'x', distance: 10 }, changingRaw), /Werkzeugwechsel/)
  assert.equal(commandFor({ action: 'motors_off' }, changingRaw).body.script, 'DISABLE_MOTORS')
})

test('Track B: paused macros block M84/DISABLE_MOTORS/SAVE_CONFIG/T1/body-M84; RESUME & conflict guards enforced', () => {
  const paused = makeTcRaw({ print_stats: { state: 'paused', filename: 'part.gcode' } })
  assert.equal(commandFor({ action: 'macro', name: 'M600' }, paused).body.script, 'M600')
  assert.equal(commandFor({ action: 'macro', name: 'CANCEL_PRINT' }, paused).body.script, 'CANCEL_PRINT')

  for (const name of ['M84', 'DISABLE_MOTORS', 'SAVE_CONFIG', 'T1', 'PARK_TOOLHEAD', 'PICKUP_TOOL', 'HELPER_WITH_M84']) {
    assert.throws(() => commandFor({ action: 'macro', name }, paused), /Druckpause gesperrt/)
  }

  // RESUME is NOT in isRecoveryMacro — blocked on toolchanger error or conflict
  const errPaused = makeTcRaw({
    print_stats: { state: 'paused', filename: 'part.gcode' },
    toolchanger: { has_detection: true, tool_number: 0, detected_tool_number: 0, status: 'error' },
  })
  assert.throws(() => commandFor({ action: 'macro', name: 'RESUME' }, errPaused), /Fehlerzustand/)

  // Multi-tool conflict blocks even INITIALIZE_TOOLCHANGER
  const conflictRaw = makeTcRaw({
    'tool T0': { detect_state: 1 },
    'tool T1': { detect_state: 1 },
  })
  assert.throws(() => commandFor({ action: 'macro', name: 'INITIALIZE_TOOLCHANGER' }, conflictRaw), /Mehrere/)
})

test('Track B: standby manual jog & move_to clamp Z lower bound to Z >= 0 even when axis_minimum[2] < 0', () => {
  const raw = makeTcRaw({
    toolhead: {
      homed_axes: 'xyz',
      position: [150, 150, 0.5, 0],
      axis_minimum: [0, 0, -5, 0],
      axis_maximum: [350, 350, 330, 0],
    },
    gcode_move: {
      homing_origin: [0, 0, 0, 0],
      gcode_position: [150, 150, 0.5, 0],
    },
  })
  assert.throws(() => commandFor({ action: 'jog', axis: 'z', distance: -1 }, raw), /Verfahrbereich/)
  assert.throws(() => commandFor({ action: 'move_to', axis: 'z', target: -0.5 }, raw), /Verfahrbereich/)
  assert.match(commandFor({ action: 'move_to', axis: 'z', target: 0 }, raw).body.script, /G1 Z0 F600/)
})

test('Track B: shared client/server guards cover Z<=300 on toolchange maintenance, print_start mismatch, and quickJog Z>=0', () => {
  const tcStatus = {
    klipperState: 'ready',
    printState: 'standby',
    idleState: 'Idle',
    isToolchanger: true,
    toolCount: 2,
    homedAxes: 'xyz',
    hasDetection: true,
    detectionMismatch: false,
    detectionConflict: false,
    toolchangerState: 'ready',
    active: 0,
    detected: 0,
    position: [150, 150, 310],
    axisMinimum: [0, 0, -5],
    axisMaximum: [350, 350, 330],
    tools: [
      { id: 0, filamentEnabled: true, filamentDetected: true },
      { id: 1, filamentEnabled: true, filamentDetected: true },
    ],
    capabilities: {
      isToolchanger: true,
      toolCount: 2,
      printStart: true,
      qgl: true,
      toolActions: { park: true, pickup: true, select: true, load: true, unload: true, clean: true, purge: true, load_all: true, unload_all: true },
      toolSelect: [true, true],
      extrusionMin: [170, 170],
      toolMax: [300, 300],
      filamentDefaults: { load: 220, unload: 220 },
    },
  }

  // Z=310 blocks load/clean on non-active T1 and unload_all/load_all, but allows same-tool load on mounted T0
  assert.match(toolActionReason(tcStatus, 'load', 1), /300 mm/)
  assert.match(toolActionReason(tcStatus, 'clean', 1), /300 mm/)
  assert.match(toolActionReason(tcStatus, 'unload_all', undefined), /300 mm/)
  assert.match(toolActionReason(tcStatus, 'load_all', undefined), /300 mm/)
  assert.equal(toolActionReason(tcStatus, 'load', 0), '')

  // print_start blocks active detectionMismatch and changing state
  assert.match(printControlReason({ ...tcStatus, detectionMismatch: true }, 'print_start'), /Werkzeugerkennung/)
  assert.match(printControlReason({ ...tcStatus, toolchangerState: 'changing' }, 'print_start'), /Werkzeugwechsel/)
  assert.equal(
    printControlReason({ ...tcStatus, toolchangerState: 'uninitialized', active: null, detected: 0, detectionMismatch: true }, 'print_start'),
    '',
  )

  // quickMotionReason / quickHomeAxisReason / quickJogReason
  assert.match(quickMotionReason({ ...tcStatus, toolchangerState: 'error' }, 'qgl'), /Toolchangerfehler/)
  assert.match(quickMotionReason({ ...tcStatus, active: null }, 'qgl'), /Kein Werkzeug/)
  assert.equal(quickHomeAxisReason({ ...tcStatus, active: null }, 'x'), '')
  assert.match(quickHomeAxisReason({ ...tcStatus, active: null }, 'z'), /Kein Werkzeug/)
  assert.match(quickJogReason({ ...tcStatus, position: [150, 150, 0.5] }, 'z', -1), /Verfahrbereich/)
})

test('Track C: presets chamberKey prototype guard, gcode CURRENT_LAYER cap, log tail 200 strip & Spoolman 500 no-wipe', async () => {
  // chamberKey sanitizes prototype pollution & invalid keys back to safe 'heater_generic chamber'
  const db1 = applyMainsailPresetMutation(
    {},
    { action: 'upsert', name: 'Bad', bed: 60, chamber: 40, chamberKey: '__proto__' },
  )
  const v1 = db1.presets.dockyard_bad.values
  assert.equal(Object.hasOwn(v1, '__proto__'), false)
  assert.equal(v1['heater_generic chamber']?.value, 40)

  const db2 = applyMainsailPresetMutation(
    {},
    { action: 'upsert', name: 'Bad2', bed: 60, chamber: 45, chamberKey: 'heater_generic constructor' },
  )
  const v2 = db2.presets.dockyard_bad2.values
  assert.equal(Object.hasOwn(v2, 'heater_generic constructor'), false)
  assert.equal(v2['heater_generic chamber']?.value, 45)

  // parseGcodeText handles extreme CURRENT_LAYER without crashing or exploding arrays
  const gcode = [
    ';LAYER_CHANGE',
    'SET_PRINT_STATS_INFO CURRENT_LAYER=99999999',
    'G1 X10 Y10 Z0.2',
    'G1 X20 Y10 E1.0',
  ].join('\n')
  const parsed = parseGcodeText(gcode)
  assert.ok(parsed.header.layerCount <= 20_000)

  // parseLogTail strips leading partial line on HTTP 200 when truncated from a larger file
  const tail = parseLogTail({
    text: 'artial-line\nline two\nline three',
    statusCode: 200,
    totalBytes: 1000,
    fetchedBytes: 31,
  })
  assert.equal(tail.truncated, true)
  assert.deepEqual(tail.lines, ['line two', 'line three'])

  // setToolSpoolmanSpool throws 502 on Moonraker 500 instead of wiping existing DB
  const failingFetch = async () => ({ ok: false, status: 500, json: async () => ({}) })
  await assert.rejects(
    () => setToolSpoolmanSpool('http://127.0.0.1:7125', 1, 12, failingFetch),
    err => err.status === 502,
  )
})

test('Track B/C HTTP: presets 500 no-wipe, save_z_offset double-apply guard, temp-file upload & Spoolman null activeTool', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dockyard-f90-'))
  let presetsGetStatus = 500
  let presetsWriteCount = 0
  let globalSpoolCalls = 0
  let uploadReceivedBytes = 0
  let saveConfigPending = false
  let currentZOffset = -0.05

  const fakeFetch = async (url, init = {}) => {
    const u = String(url)
    if (u.includes('/printer/objects/list')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ result: { objects: ['extruder', 'heater_bed', 'probe', 'gcode_move', 'virtual_sdcard'] } }),
      }
    }
    if (u.includes('/printer/objects/query')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          result: {
            status: {
              webhooks: { state: 'ready' },
              print_stats: { state: 'standby', filename: '' },
              idle_timeout: { state: 'Idle' },
              toolhead: { homed_axes: 'xyz', position: [100, 100, 10, 0], axis_minimum: [0, 0, -2, 0], axis_maximum: [250, 250, 250, 0] },
              gcode_move: { homing_origin: [0, 0, currentZOffset, 0], gcode_position: [100, 100, 10, 0] },
              extruder: { temperature: 25, target: 0, power: 0 },
              heater_bed: { temperature: 25, target: 0, power: 0 },
              configfile: {
                save_config_pending: saveConfigPending,
                settings: {
                  extruder: { max_temp: 300 },
                  heater_bed: { max_temp: 120 },
                  probe: {},
                  stepper_z: { endstop_pin: 'probe:z_virtual_endstop' },
                  virtual_sdcard: {},
                },
              },
            },
          },
        }),
      }
    }
    if (u.includes('/server/database/item?namespace=mainsail&key=presets')) {
      return { ok: presetsGetStatus === 200, status: presetsGetStatus, json: async () => ({ result: { value: {} } }) }
    }
    if (u.includes('/server/database/item?namespace=dockyard&key=tool_spools')) {
      return { ok: false, status: 404, json: async () => ({}) }
    }
    if (u.includes('/server/database/item') && init.method === 'POST') {
      const body = JSON.parse(init.body)
      if (body.namespace === 'mainsail') presetsWriteCount += 1
      return { ok: true, status: 200, json: async () => ({ result: { value: body.value } }) }
    }
    if (u.includes('/server/spoolman/spool_id')) {
      globalSpoolCalls += 1
      return { ok: true, status: 200, json: async () => ({ result: { spool_id: 7 } }) }
    }
    if (u.includes('/server/spoolman/proxy')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          result: { id: 7, remaining_weight: 500, filament: { name: 'Black', material: 'PLA', color_hex: '111111' } },
        }),
      }
    }
    if (u.includes('/server/files/upload')) {
      const file = init.body.get('file')
      uploadReceivedBytes = (await file.arrayBuffer()).byteLength
      return { ok: true, status: 200, json: async () => ({ item: { path: 'sub/benchy.gcode' } }) }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }

  class InstantWs {
    constructor() {
      this.readyState = 1
      setTimeout(() => this.onopen?.(), 0)
    }
    send(raw) {
      const msg = JSON.parse(raw)
      setTimeout(() => {
        this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: 'ok' }) })
      }, 0)
    }
    close() {}
  }

  const store = createSettingsStore({
    filePath: path.join(dir, 'settings.json'),
    env: { PRINTER_URL: 'http://127.0.0.1:7125', PRINTER_NAME: 'TEST' },
  })
  const runtime = createPrinterRuntime({ store, fetchImpl: fakeFetch })
  const server = http.createServer((req, res) => {
    runtime.printerMiddleware(req, res, () => {
      res.statusCode = 404
      res.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`

  try {
    // 1. POST /api/presets refuses to wipe DB on HTTP 500
    const badPreset = await fetch(`${base}/api/presets`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json', 'X-Cockpit-Request': '1' },
      body: JSON.stringify({ action: 'upsert', name: 'ASA', extruder: 255, bed: 105 }),
    })
    assert.equal(badPreset.status, 502)
    assert.equal(presetsWriteCount, 0)

    // 2. Per-tool Spoolman with no live snapshot (activeToolNum=null) does NOT clobber global Spoolman
    const spRes = await fetch(`${base}/api/spoolman/active`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json', 'X-Cockpit-Request': '1' },
      body: JSON.stringify({ tool: 0, spoolId: 7 }),
    })
    assert.equal(spRes.status, 200)
    assert.equal(globalSpoolCalls, 0)

    // 3. G-Code upload validates directory traversal & spools cleanly via temp file
    const badDir = await fetch(`${base}/api/print/upload`, {
      method: 'POST',
      headers: {
        Origin: base,
        'X-Cockpit-Request': '1',
        'X-Gcode-Filename': 'benchy.gcode',
        'X-Gcode-Path': '../evil',
      },
      body: 'G28\n',
    })
    assert.equal(badDir.status, 400)

    const goodUp = await fetch(`${base}/api/print/upload`, {
      method: 'POST',
      headers: {
        Origin: base,
        'X-Cockpit-Request': '1',
        'X-Gcode-Filename': 'benchy.gcode',
        'X-Gcode-Path': 'sub',
      },
      body: '; test gcode\nG28\n',
    })
    assert.equal(goodUp.status, 200)
    const upJson = await goodUp.json()
    assert.equal(upJson.size, 17)
    assert.equal(uploadReceivedBytes, 17)

    // 4. save_z_offset server-side double-apply guard
    await runtime.control({ action: 'save_z_offset' }, { WebSocketImpl: InstantWs })
    saveConfigPending = true
    await assert.rejects(
      () => runtime.control({ action: 'save_z_offset' }, { WebSocketImpl: InstantWs }),
      err => err.status === 409 && /bereits für SAVE_CONFIG/.test(err.message),
    )
    // Changing Z offset unlocks applying again
    currentZOffset = -0.075
    const secondOk = await runtime.control({ action: 'save_z_offset' }, { WebSocketImpl: InstantWs })
    assert.ok(secondOk.message)
  } finally {
    runtime.closeLiveFeed()
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Track C Multi-Printer: switching global active printer does NOT emit activePrinterChanged/printerUrlChanged to pinned Kiosk SSE streams', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dockyard-f90-sse-'))
  const store = createSettingsStore({
    filePath: path.join(dir, 'settings.json'),
    env: { PRINTER_URL: 'http://127.0.0.1:7125', PRINTER_NAME: 'A' },
  })
  const cur = store.getSettings()
  await store.saveSettings({
    activePrinterId: 'a',
    printers: [
      { ...cur.printers[0], id: 'a', name: 'Printer A', url: 'http://127.0.0.1:7125' },
      { ...cur.printers[0], id: 'b', name: 'Printer B', url: 'http://127.0.0.1:7126' },
    ],
    network: cur.network,
  })

  const fakeFetch = async () => ({ ok: false, status: 404, json: async () => ({}) })
  const runtime = createPrinterRuntime({ store, fetchImpl: fakeFetch })
  const server = http.createServer((req, res) => {
    runtime.printerMiddleware(req, res, () => {
      res.statusCode = 404
      res.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`

  const pinnedEvents = []
  const unpinnedEvents = []
  const openSse = (urlPath, target) =>
    new Promise(resolve => {
      const req = http.get(`${base}${urlPath}`, res => {
        let buf = ''
        res.on('data', chunk => {
          buf += chunk.toString('utf8')
          const parts = buf.split('\n\n')
          buf = parts.pop()
          for (const frame of parts) {
            const evMatch = /^event:\s*(\S+)/m.exec(frame)
            const dataMatch = /^data:\s*(.+)$/m.exec(frame)
            if (evMatch && dataMatch) {
              try {
                target.push({ event: evMatch[1], data: JSON.parse(dataMatch[1]) })
              } catch {}
            }
          }
        })
        resolve({ req, res })
      })
    })

  const pinned = await openSse('/api/events?printer=a&lite=1', pinnedEvents)
  const unpinned = await openSse('/api/events', unpinnedEvents)

  try {
    const swRes = await fetch(`${base}/api/settings/switch`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json', 'X-Cockpit-Request': '1' },
      body: JSON.stringify({ printerId: 'b' }),
    })
    assert.equal(swRes.status, 200)
    await new Promise(r => setTimeout(r, 60))

    const pinnedSettings = pinnedEvents.filter(e => e.event === 'settings')
    const unpinnedSettings = unpinnedEvents.filter(e => e.event === 'settings')
    assert.ok(unpinnedSettings.some(e => e.data.activePrinterChanged === true))
    assert.ok(pinnedSettings.length >= 1)
    assert.equal(
      pinnedSettings.some(e => e.data.activePrinterChanged === true || e.data.printerUrlChanged === true),
      false,
    )
  } finally {
    pinned.req.destroy()
    unpinned.req.destroy()
    runtime.closeLiveFeed()
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

