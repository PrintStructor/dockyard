import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { commandFor, capabilities } from '../server/control.mjs'
import { isVirtualZEndstopPin } from '../server/print-controls.mjs'
import { calibrationCapabilities } from '../server/calibration.mjs'
import { normalizeStatus } from '../server/status.mjs'
import { createLiveFeed, createPromptParser } from '../server/live.mjs'
import { createSettingsStore } from '../server/settings.mjs'
import { createPrinterRuntime } from '../server/printer.mjs'
import { createBacklightController } from '../server/backlight.mjs'
import { computeDimScrimOpacity } from '../src/touch/touch-config.mjs'

function tcReadyRaw(overrides = {}) {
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
    toolchanger: {
      has_detection: true,
      tool_number: 0,
      detected_tool_number: 0,
      status: 'ready',
    },
    extruder: { temperature: 220, target: 220, power: 0.4, can_extrude: true },
    extruder1: { temperature: 25, target: 0, power: 0, can_extrude: false },
    heater_bed: { temperature: 60, target: 60, power: 0.3 },
    'tool T0': { detect_state: 1 },
    'tool T1': { detect_state: 0 },
    configfile: {
      settings: {
        toolchanger: {},
        'tool t0': {},
        'tool t1': {},
        extruder: { max_temp: 300, min_extrude_temp: 170 },
        extruder1: { max_temp: 300, min_extrude_temp: 170 },
        heater_bed: { max_temp: 120 },
        quad_gantry_level: {},
        bed_mesh: {},
        'gcode_macro m600': { gcode: 'PAUSE' },
        'gcode_macro g32': { gcode: 'G28\nQUAD_GANTRY_LEVEL' },
        'gcode_macro print_start': { gcode: 'G28' },
        'gcode_macro custom_home_helper': { gcode: 'G28 X Y' },
        'gcode_macro initialize_toolchanger': { gcode: 'INITIALIZE_TOOLCHANGER' },
        'gcode_macro fine_quad_gantry_level': {},
        'gcode_macro beacon_calibrate_nozzle_temp_offset': {},
        'gcode_macro beacon_measure_gantry_twist': {},
        'gcode_macro beacon_poke_test': {},
        'gcode_macro nudge_calibrate_ring_xy': {},
      },
    },
    ...overrides,
  }
}

test('S1 Hardware Safety: home xy runs G28 X Y, move_to compensates homing_origin Z-offset, and preheat blocks mid-print', () => {
  const raw = tcReadyRaw()
  const xyCmd = commandFor({ action: 'home', axis: 'xy' }, raw)
  assert.equal(xyCmd.body.script, 'G28 X Y')
  assert.equal(xyCmd.label, 'X + Y homen')

  // Negative tool Z-offset (-1.2mm): machine Z=5.0 must emit G1 Z6.2 so nozzle lands at machine Z=5.0 (never Z=3.8!)
  const offsetRaw = tcReadyRaw({
    gcode_move: { homing_origin: [0.25, -0.5, -1.2, 0] },
  })
  const moveZ = commandFor({ action: 'move_to', axis: 'z', target: 5 }, offsetRaw)
  assert.match(moveZ.body.script, /G90\nG1 Z6\.2 F600\nM400/)

  const moveX = commandFor({ action: 'move_to', axis: 'x', target: 100 }, offsetRaw)
  assert.match(moveX.body.script, /G90\nG1 X99\.75 F3000\nM400/)

  // Preheat blocked during printing, atomic multi-tool preheat works in standby
  const printing = tcReadyRaw({ print_stats: { state: 'printing', filename: 'a.gcode' } })
  assert.throws(() => commandFor({ action: 'preheat', extruder: 210, bed: 60 }, printing), err => err.status === 409)

  const preheatT1 = commandFor({ action: 'preheat', extruder: 215, bed: 65, tool: 1 }, raw)
  assert.ok(preheatT1.body.script.includes('SET_HEATER_TEMPERATURE HEATER=extruder1 TARGET=215'))
  assert.ok(preheatT1.body.script.includes('SET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=65'))

  const preheatAll = commandFor({ action: 'preheat', extruder: 140, bed: 100, allTools: true }, raw)
  assert.ok(preheatAll.body.script.includes('HEATER=extruder TARGET=140'))
  assert.ok(preheatAll.body.script.includes('HEATER=extruder1 TARGET=140'))
  assert.ok(preheatAll.body.script.includes('HEATER=heater_bed TARGET=100'))
})

test('S1 Interlocks: calibration, paused macros, extrude max_extrude_only_distance & virtual Z endstop detection', () => {
  // 1. Calibration blocks LOAD_WATCH, error, mismatch, conflict, empty shuttle, and unhomed expansion/twist/poke
  const watchRaw = tcReadyRaw({ 'gcode_macro LOAD_WATCH': { active: 1 } })
  assert.throws(() => commandFor({ action: 'calibrate_fine_qgl' }, watchRaw), /Einlegehilfe/)

  const errTc = tcReadyRaw({ toolchanger: { has_detection: true, tool_number: 0, detected_tool_number: 0, status: 'error' } })
  assert.throws(() => commandFor({ action: 'calibrate_fine_qgl' }, errTc), /Fehlerzustand/)

  const emptyShuttle = tcReadyRaw({
    toolchanger: { has_detection: true, tool_number: -1, detected_tool_number: -1, status: 'ready' },
    'tool T0': { detect_state: 0 },
  })
  assert.throws(() => commandFor({ action: 'calibrate_fine_qgl' }, emptyShuttle), /Kein Werkzeug/)

  const unhomed = tcReadyRaw({ toolhead: { homed_axes: 'xy', position: [100, 100, 10, 0] } })
  assert.throws(() => commandFor({ action: 'calibrate_nozzle_expansion', tool: 0 }, unhomed), /homen/)
  assert.throws(() => commandFor({ action: 'calibrate_gantry_twist' }, unhomed), /homen/)
  assert.throws(() => commandFor({ action: 'calibrate_beacon_poke' }, unhomed), /homen/)

  // 2. Paused macros allow M600, block G32 / PRINT_START / G28-containing macros; error TC blocks non-recovery macros
  const paused = tcReadyRaw({ print_stats: { state: 'paused', filename: 'p.gcode' } })
  assert.equal(commandFor({ action: 'macro', name: 'M600' }, paused).body.script, 'M600')
  assert.throws(() => commandFor({ action: 'macro', name: 'G32' }, paused), /Druckpause gesperrt/)
  assert.throws(() => commandFor({ action: 'macro', name: 'PRINT_START' }, paused), /Druckpause gesperrt/)
  assert.throws(() => commandFor({ action: 'macro', name: 'CUSTOM_HOME_HELPER' }, paused), /Druckpause gesperrt/)

  assert.throws(() => commandFor({ action: 'macro', name: 'M600' }, errTc), /Fehlerzustand/)
  assert.equal(commandFor({ action: 'macro', name: 'INITIALIZE_TOOLCHANGER' }, errTc).body.script, 'INITIALIZE_TOOLCHANGER')

  // 3. Manual extrude respects Klipper max_extrude_only_distance (default 50mm) & TC error state
  const stockRaw = tcReadyRaw()
  assert.equal(capabilities(stockRaw).maxExtrudeOnlyDistance, 50)
  assert.throws(() => commandFor({ action: 'extrude', tool: 0, distance: 100, speed: 5 }, stockRaw), /max_extrude_only_distance/)
  assert.ok(commandFor({ action: 'extrude', tool: 0, distance: 50, speed: 5 }, stockRaw).body.script.includes('G1 E50'))
  assert.throws(() => commandFor({ action: 'extrude', tool: 0, distance: 10, speed: 5 }, errTc), /Toolchanger/)

  const customExtRaw = tcReadyRaw()
  customExtRaw.configfile.settings.extruder.max_extrude_only_distance = 120
  assert.equal(capabilities(customExtRaw).maxExtrudeOnlyDistance, 120)
  assert.ok(commandFor({ action: 'extrude', tool: 0, distance: 100, speed: 5 }, customExtRaw).body.script.includes('G1 E100'))

  // 4. Virtual Z endstops (Cartographer, Scanner, Eddy, TMC sensorless) & case-insensitive chamber
  for (const pin of ['probe:z_virtual_endstop', 'beacon', 'cartographer:z_virtual_endstop', 'scanner:z_virtual_endstop', 'eddy:z_virtual_endstop', 'tmc2209_stepper_z:virtual_endstop']) {
    assert.equal(isVirtualZEndstopPin(pin), true, `expected ${pin} to be virtual`)
    assert.equal(calibrationCapabilities({ stepper_z: { endstop_pin: pin } }).zEndstopCalibrate, false)
  }
  assert.equal(normalizeStatus({ 'temperature_sensor chamber': { temperature: 44.5 } }).chamber, 44.5)
})

test('S1 Single-Engine Multi-Printer Pool, Security (Unicode download, SVG XSS block, log tail cap) & Queue/Console locks', async () => {
  let releaseHome = null
  const wsScripts = []
  let mockToolchangerStatus = 'ready'
  let mockPrintState = 'standby'
  let mockCameraType = 'image/svg+xml'

  class PoolWS {
    constructor() {
      this.readyState = 1
      setImmediate(() => this.onopen?.())
    }
    send(payload) {
      const msg = JSON.parse(payload)
      if (msg.method === 'printer.gcode.script') {
        const script = msg.params?.script ?? ''
        wsScripts.push(script)
        if (script === 'G28') {
          releaseHome = () => this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: 'ok' }) })
          return
        }
        setImmediate(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: 'ok' }) }))
      }
    }
    close() {
      this.readyState = 3
    }
  }

  const mockMoonraker = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    for await (const _ of req) { /* drain */ }
    if (u.pathname === '/printer/objects/list') {
      res.setHeader('Content-Type', 'application/json')
      return res.end(JSON.stringify({ result: { objects: ['webhooks', 'print_stats', 'idle_timeout', 'fan', 'toolhead', 'toolchanger', 'configfile'] } }))
    }
    if (u.pathname === '/printer/objects/query') {
      res.setHeader('Content-Type', 'application/json')
      return res.end(
        JSON.stringify({
          result: {
            status: {
              webhooks: { state: 'ready' },
              print_stats: { state: mockPrintState, filename: '' },
              idle_timeout: { state: 'Idle' },
              toolhead: { homed_axes: 'xyz' },
              toolchanger: { status: mockToolchangerStatus, has_detection: false, tool_number: 0 },
              fan: { speed: 0 },
              configfile: { settings: { extruder: { max_temp: 300 }, heater_bed: { max_temp: 120 }, fan: {}, toolchanger: {} } },
            },
          },
        }),
      )
    }
    if (u.pathname === '/printer/emergency_stop' && req.method === 'POST') {
      res.setHeader('Content-Type', 'application/json')
      return res.end(JSON.stringify({ result: 'ok' }))
    }
    if (u.pathname.startsWith('/server/files/gcodes/')) {
      res.setHeader('Content-Type', 'text/plain')
      return res.end('; GCODE UNICODE\n')
    }
    if (u.pathname === '/snapshot') {
      res.setHeader('Content-Type', mockCameraType)
      return res.end(mockCameraType === 'image/svg+xml' ? '<svg onload=alert(1)/>' : Buffer.from([137, 80, 78, 71]))
    }
    if (u.pathname === '/server/files/logs/klippy.log') {
      // Simulate upstream ignoring Range and returning 200 OK with 256 KB
      res.statusCode = 200
      res.setHeader('Content-Type', 'text/plain')
      return res.end('A'.repeat(200_000) + '\nTAIL_MARKER_LINE\n')
    }
    if (u.pathname === '/server/job_queue/start' && req.method === 'POST') {
      res.setHeader('Content-Type', 'application/json')
      return res.end(JSON.stringify({ result: { queue_state: 'loading', queued_jobs: [] } }))
    }
    res.statusCode = 404
    res.end('{}')
  })

  await new Promise(resolve => mockMoonraker.listen(0, '127.0.0.1', resolve))
  const mockUrl = `http://127.0.0.1:${mockMoonraker.address().port}`
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dockyard-s1-pool-'))
  const store = createSettingsStore({
    filePath: path.join(dir, '.dockyard-settings.json'),
    env: { PRINTER_URL: mockUrl, PRINTER_NAME: 'STORMTROOPER' },
  })
  const cur = store.getSettings()
  await store.saveSettings({
    activePrinterId: 'stormtrooper',
    printers: [
      {
        ...cur.printers[0],
        id: 'stormtrooper',
        name: 'STORMTROOPER',
        url: mockUrl,
        cameras: [{ id: 'cam0', name: 'Cam', service: 'mjpeg', url: `${mockUrl}/stream`, snapshotUrl: `${mockUrl}/snapshot`, enabled: true }],
      },
      { ...cur.printers[0], id: 'v0', name: 'VORON-V0', url: mockUrl },
    ],
    network: cur.network,
  })

  const runtime = createPrinterRuntime({ store })
  const apiServer = http.createServer((req, res) => runtime.printerMiddleware(req, res, () => res.end('next')))
  await new Promise(resolve => apiServer.listen(0, '127.0.0.1', resolve))
  const apiOrigin = `http://127.0.0.1:${apiServer.address().port}`

  try {
    // 1. Single-Engine: unpinned '/' and pinned '?printer=stormtrooper' share ONE engine!
    const homePromise = runtime.control({ action: 'home', axis: 'all' }, { async: true, WebSocketImpl: PoolWS })
    assert.equal((await homePromise).statusCode, 202)
    assert.equal(runtime._getEngineCount(), 1)

    // Hitting ?printer=stormtrooper MUST see the SAME currentJob (rejecting concurrent home with 409!)
    const pinnedHomeRes = await fetch(`${apiOrigin}/api/control?printer=stormtrooper`, {
      method: 'POST',
      headers: { Origin: apiOrigin, 'X-Cockpit-Request': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'home', axis: 'all' }),
    })
    assert.equal(pinnedHomeRes.status, 409)
    assert.equal(runtime._getEngineCount(), 1)

    // 'console' and 'heaters_off' are NO LONGER non-blocking during currentJob (must return 409!)
    await assert.rejects(
      () => runtime.control({ action: 'console', script: 'M114' }, { WebSocketImpl: PoolWS }),
      err => err.status === 409,
    )
    await assert.rejects(
      () => runtime.control({ action: 'heaters_off' }, { WebSocketImpl: PoolWS }),
      err => err.status === 409,
    )

    // Touch E-Stop via ?printer=stormtrooper aborts Desktop's active job immediately!
    const estopRes = await fetch(`${apiOrigin}/api/control?printer=stormtrooper`, {
      method: 'POST',
      headers: { Origin: apiOrigin, 'X-Cockpit-Request': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'emergency_stop' }),
    })
    assert.equal(estopRes.status, 200)
    await new Promise(r => setTimeout(r, 40))
    assert.equal(runtime.getControlState().job, null)

    // 2. Unicode G-code download does NOT crash Node with ERR_INVALID_CHAR and sends RFC 5987 header
    const uniDl = await fetch(`${apiOrigin}/api/print/download?filename=${encodeURIComponent('Muster—Test €.gcode')}`)
    assert.equal(uniDl.status, 200)
    const disp = uniDl.headers.get('content-disposition') || ''
    assert.ok(disp.includes("filename*=UTF-8''"))
    assert.equal(uniDl.headers.get('x-content-type-options'), 'nosniff')

    // 3. Camera SVG XSS blocked; raster PNG allowed with nosniff + sandbox CSP
    mockCameraType = 'image/svg+xml'
    const svgRes = await fetch(`${apiOrigin}/api/camera/cam0`)
    assert.equal(svgRes.status, 502)

    mockCameraType = 'image/png'
    const pngRes = await fetch(`${apiOrigin}/api/camera/cam0`)
    assert.equal(pngRes.status, 200)
    assert.equal(pngRes.headers.get('x-content-type-options'), 'nosniff')
    assert.match(pngRes.headers.get('content-security-policy') || '', /sandbox/)

    // 4. logs/tail caps RAM on HTTP 200 full-file response and retains tail marker
    const tailRes = await fetch(`${apiOrigin}/api/system/logs/tail?path=klippy.log`)
    assert.equal(tailRes.status, 200)
    const tailData = await tailRes.json()
    assert.ok(tailData.fetchedBytes <= 131_072)
    assert.ok(tailData.lines.some(line => line.includes('TAIL_MARKER_LINE')))

    // 5. Queue start blocked when toolchanger is in error state!
    mockToolchangerStatus = 'error'
    const qStartBlocked = await fetch(`${apiOrigin}/api/print/queue`, {
      method: 'POST',
      headers: { Origin: apiOrigin, 'X-Cockpit-Request': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'start' }),
    })
    assert.equal(qStartBlocked.status, 409)
    mockToolchangerStatus = 'ready'

    // 6. Pinned engine fails closed (404) if its profile is deleted — NEVER falls back to stormtrooper!
    const v0Engine = createPrinterRuntime({ store, pinnedPrinterId: 'v0' })
    const latest = store.getSettings()
    await store.saveSettings({
      activePrinterId: 'stormtrooper',
      printers: latest.printers.filter(p => p.id === 'stormtrooper'),
      network: latest.network,
    })
    await assert.rejects(() => v0Engine.control({ action: 'heaters_off' }), err => err.status === 404)
    v0Engine.closeLiveFeed()
  } finally {
    releaseHome?.()
    runtime.closeLiveFeed()
    apiServer.close()
    mockMoonraker.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('S1/T2 Live Feed: stale prompts clear on Klipper shutdown, ?lite=1 avoids ping starvation & skips console spam', async () => {
  let activeSocket = null
  class MockLiveWS {
    constructor() {
      this.readyState = 1
      activeSocket = this
      setImmediate(() => this.onopen?.())
    }
    send(payload) {
      const msg = JSON.parse(payload)
      if (msg.id === 1) {
        setImmediate(() =>
          this.onmessage?.({
            data: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { objects: ['heater_bed', 'neopixel et0_leds'] } }),
          }),
        )
      } else if (msg.id === 2) {
        setImmediate(() =>
          this.onmessage?.({
            data: JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              result: { status: { heater_bed: { temperature: 25 }, 'neopixel et0_leds': { color_data: [[0, 0, 0, 0]] } } },
            }),
          }),
        )
      } else if (msg.id === 3) {
        setImmediate(() =>
          this.onmessage?.({
            data: JSON.stringify({
              jsonrpc: '2.0',
              id: 3,
              result: { status: { 'neopixel et0_leds': { color_data: [[Math.random(), 0, 0, 0]] } } },
            }),
          }),
        )
      }
    }
    close() {
      this.readyState = 3
      this.onclose?.()
    }
  }

  const feed = createLiveFeed({
    printer: 'http://127.0.0.1:1999',
    baseObjects: ['heater_bed', 'neopixel et0_leds'],
    snapshot: raw => ({ bed: raw.heater_bed?.temperature }),
    WebSocketImpl: MockLiveWS,
    ledPollMs: 40,
    activeLedPollMs: 40,
    pingIntervalMs: 120,
    liteThrottleMs: 100,
  })

  const makeClient = url => {
    const events = []
    return {
      events,
      req: { url },
      res: {
        destroyed: false,
        writableLength: 0,
        setHeader() {},
        flushHeaders() {},
        write(chunk) {
          const m = chunk.match(/^event: (\w+)\ndata: (.+)\n\n$/s)
          if (m) events.push({ event: m[1], data: JSON.parse(m[2]) })
        },
        end() {},
        destroy() {},
        on() {},
      },
    }
  }

  try {
    const full = makeClient('/api/events')
    const lite = makeClient('/api/events?lite=1')
    feed.handle(full.req, full.res)
    feed.handle(lite.req, lite.res)

    await new Promise(r => setTimeout(r, 260))

    // Even while Desktop receives continuous ledOnly frames, ?lite=1 MUST still receive ping!
    assert.ok(lite.events.some(e => e.event === 'ping'), 'expected ?lite=1 client to receive ping without starvation')

    // Console broadcast goes to full client only, skipped for ?lite=1
    feed.emitConsole({ time: 1, type: 'response', message: 'echo: hello' })
    assert.ok(full.events.some(e => e.event === 'console'))
    assert.equal(lite.events.some(e => e.event === 'console'), false)

    // Open prompt, then trigger Klipper shutdown -> prompt MUST clear and broadcast { open: false }!
    activeSocket.onmessage?.({
      data: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notify_gcode_response',
        params: ['// action:prompt_begin Check\n// action:prompt_button OK|M114|primary\n// action:prompt_show'],
      }),
    })
    assert.equal(feed.getActivePrompt()?.open, true)
    assert.ok(lite.events.some(e => e.event === 'prompt' && e.data.open === true))

    activeSocket.onmessage?.({
      data: JSON.stringify({ jsonrpc: '2.0', method: 'notify_klippy_shutdown', params: [] }),
    })
    assert.equal(feed.getActivePrompt(), null)
    assert.ok(lite.events.some(e => e.event === 'prompt' && e.data.open === false))
  } finally {
    feed.close()
  }

  // Prompt parser caps excessive items cleanly and clones on show
  const parser = createPromptParser()
  parser.feed('// action:prompt_begin Big')
  for (let i = 0; i < 100; i++) parser.feed(`// action:prompt_text Line ${i}`)
  const shown = parser.feed('// action:prompt_show')
  assert.equal(shown.items.length, 64)
})

test('T2 Hardware DSI Backlight controller: reads/writes mock sysfs brightness & bl_power, handles missing dir gracefully', async () => {
  const missingCtrl = createBacklightController({ rootDir: '/nonexistent-dockyard-backlight-dir' })
  const missingState = await missingCtrl.getState()
  assert.equal(missingState.available, false)

  const dir = await mkdtemp(path.join(os.tmpdir(), 'dockyard-bl-'))
  const devDir = path.join(dir, '10-0045')
  await mkdir(devDir, { recursive: true })
  await writeFile(path.join(devDir, 'max_brightness'), '255\n')
  await writeFile(path.join(devDir, 'brightness'), '204\n')
  await writeFile(path.join(devDir, 'bl_power'), '0\n')

  try {
    const ctrl = createBacklightController({ rootDir: dir })
    const initial = await ctrl.getState()
    assert.equal(initial.available, true)
    assert.equal(initial.writable, true)
    assert.equal(initial.device, '10-0045')
    assert.equal(initial.brightness, 80)
    assert.equal(initial.power, 'on')

    const dimmed = await ctrl.setState({ brightness: 20, power: 'on' })
    assert.equal(dimmed.brightness, 20)
    assert.equal((await readFile(path.join(devDir, 'brightness'), 'utf8')).trim(), '51')

    const off = await ctrl.setState({ power: 'off' })
    assert.equal(off.power, 'off')
    assert.equal((await readFile(path.join(devDir, 'bl_power'), 'utf8')).trim(), '1')
    assert.equal((await readFile(path.join(devDir, 'brightness'), 'utf8')).trim(), '0')

    const on = await ctrl.setState({ power: 'on' })
    assert.equal(on.power, 'on')
    assert.equal((await readFile(path.join(devDir, 'bl_power'), 'utf8')).trim(), '0')
    assert.equal((await readFile(path.join(devDir, 'brightness'), 'utf8')).trim(), '51')

    // Binary backlight (max_brightness=1) never truncates nonzero brightness to 0
    await writeFile(path.join(devDir, 'max_brightness'), '1\n')
    const binOn = await ctrl.setState({ brightness: 15, power: 'on' })
    assert.equal(binOn.raw, 1)
    assert.equal((await readFile(path.join(devDir, 'brightness'), 'utf8')).trim(), '1')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  // Software dimming scrim covers non-PWM DSI panels cleanly and gently dims clock screensaver
  assert.equal(computeDimScrimOpacity(100), 0)
  assert.ok(computeDimScrimOpacity(70) > 0.2 && computeDimScrimOpacity(70) < 0.35)
  assert.ok(computeDimScrimOpacity(40) > 0.45 && computeDimScrimOpacity(40) < 0.65)
  assert.ok(computeDimScrimOpacity(15) >= 0.7 && computeDimScrimOpacity(15) <= 0.78)
  assert.equal(computeDimScrimOpacity(15, { useHardwarePwm: true }), 0)
  assert.equal(computeDimScrimOpacity(100, { sleeping: true }), 0.32)
  assert.ok(computeDimScrimOpacity(15, { sleeping: true }) >= 0.7)
  assert.equal(computeDimScrimOpacity(15, { sleeping: true, useHardwarePwm: true }), 0)
})
