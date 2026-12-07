import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { normalizePresets, applyMainsailPresetMutation } from '../server/presets.mjs'
import { setToolSpoolmanSpool } from '../server/spoolman.mjs'
import { commandFor, capabilities, findChamberController } from '../server/control.mjs'
import { normalizeAnnouncements } from '../server/machine.mjs'
import { createSettingsStore } from '../server/settings.mjs'
import { createPrinterRuntime } from '../server/printer.mjs'

function tcChamberRaw(overrides = {}) {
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
    extruder: { temperature: 25, target: 0, power: 0 },
    extruder1: { temperature: 25, target: 0, power: 0 },
    extruder2: { temperature: 25, target: 0, power: 0 },
    heater_bed: { temperature: 28, target: 0, power: 0 },
    'heater_generic chamber': { temperature: 30, target: 0, power: 0 },
    'tool T0': { detect_state: 1 },
    'tool T1': { detect_state: 0 },
    'tool T2': { detect_state: 0 },
    configfile: {
      settings: {
        toolchanger: {},
        'tool T0': {},
        'tool T1': {},
        'tool T2': {},
        extruder: { max_temp: 300, min_extrude_temp: 170 },
        extruder1: { max_temp: 300, min_extrude_temp: 170 },
        extruder2: { max_temp: 260, min_extrude_temp: 170 },
        heater_bed: { max_temp: 125 },
        'heater_generic chamber': { max_temp: 75 },
      },
    },
    ...overrides,
  }
}

test('Paket D3 Presets: preserves mixed per-tool temperatures & chamber targets without flattening', () => {
  const db = applyMainsailPresetMutation(
    {},
    {
      action: 'upsert',
      name: 'ABS+HIPS',
      tools: [255, 230, 0],
      bed: 110,
      chamber: 55,
      chamberKey: 'heater_generic chamber',
      toolCount: 3,
    },
  )

  const list = normalizePresets({ mainsail: db, toolCount: 3 })
  const mix = list.find(p => p.name === 'ABS+HIPS')
  assert.ok(mix)
  assert.deepEqual(mix.tools, [255, 230, null])
  assert.equal(mix.bed, 110)
  assert.equal(mix.chamber, 55)

  // Reject out-of-range chamber temp
  assert.throws(
    () =>
      applyMainsailPresetMutation(db, {
        action: 'upsert',
        name: 'TooHotChamber',
        bed: 100,
        chamber: 150,
      }),
    /Kammer-Preset/,
  )
})

test('Paket D3 Preheat: supports mixed per-tool map + chamber heater/temp_fan with full safety guards', () => {
  const raw = tcChamberRaw()
  const caps = capabilities(raw)
  assert.deepEqual(caps.chamberHeater, {
    kind: 'heater_generic',
    name: 'chamber',
    key: 'heater_generic chamber',
    maxTemp: 70,
  })

  const cmd = commandFor(
    { action: 'preheat', tools: { 0: 255, 1: 230 }, bed: 110, chamber: 55 },
    raw,
  )
  assert.equal(
    cmd.body.script,
    [
      'SET_HEATER_TEMPERATURE HEATER=extruder TARGET=255',
      'SET_HEATER_TEMPERATURE HEATER=extruder1 TARGET=230',
      'SET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=110',
      'SET_HEATER_TEMPERATURE HEATER=chamber TARGET=55',
    ].join('\n'),
  )

  // Temperature-fan chamber fallback works too
  const fanRaw = tcChamberRaw({
    'heater_generic chamber': undefined,
    'temperature_fan chamber_exhaust': { temperature: 32, target: 40 },
    configfile: {
      settings: {
        ...raw.configfile.settings,
        'heater_generic chamber': undefined,
        'temperature_fan chamber_exhaust': { max_temp: 65 },
      },
    },
  })
  const ctrl = findChamberController(fanRaw)
  assert.equal(ctrl?.kind, 'temperature_fan')
  const fanCmd = commandFor({ action: 'preheat', chamber: 45 }, fanRaw)
  assert.equal(fanCmd.body.script, 'SET_TEMPERATURE_FAN_TARGET TEMPERATURE_FAN=chamber_exhaust TARGET=45')

  // Rejects over-limit tool2 (max 255) & chamber (>70) & paused multi-tool
  assert.throws(() => commandFor({ action: 'preheat', tools: { 2: 260 } }, raw), /Zieltemperatur/)
  assert.throws(() => commandFor({ action: 'preheat', chamber: 75 }, raw), /Zieltemperatur/)
  assert.throws(
    () =>
      commandFor(
        { action: 'preheat', tools: { 0: 250, 1: 230 } },
        tcChamberRaw({ print_stats: { state: 'paused', filename: 'x.gcode' } }),
      ),
    /gesperrt/,
  )
  assert.throws(
    () =>
      commandFor(
        { action: 'preheat', tools: { 0: 250 } },
        tcChamberRaw({ print_stats: { state: 'printing', filename: 'x.gcode' } }),
      ),
    /gesperrt/,
  )
})

test('Paket D3 Announcements normalization strips unsafe URLs and sorts active high-priority first', () => {
  const entries = normalizeAnnouncements({
    entries: [
      { entry_id: 'a', title: 'Old dismissed', priority: 'high', dismissed: true, date: 300, url: 'https://example.org/a' },
      { entry_id: 'b', title: 'Normal notice', priority: 'normal', dismissed: false, date: 200, url: 'javascript:alert(1)' },
      { entry_id: 'c', title: 'Urgent update', priority: 'high', dismissed: false, date: 100, url: 'https://moonraker.readthedocs.io/' },
    ],
  })
  assert.equal(entries.length, 3)
  assert.equal(entries[0].entryId, 'c')
  assert.equal(entries[0].url, 'https://moonraker.readthedocs.io/')
  assert.equal(entries[1].entryId, 'b')
  assert.equal(entries[1].url, null)
  assert.equal(entries[2].entryId, 'a')
  assert.equal(entries[2].dismissed, true)
})

test('Paket D3 HTTP: per-tool Spoolman assignment & Moonraker announcements list/dismiss end-to-end', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dockyard-d3-http-'))
  let toolSpoolsDb = {}
  let globalSpoolId = 7
  let dismissedIds = []

  const spoolsById = {
    7: {
      id: 7,
      remaining_weight: 650,
      initial_weight: 1000,
      filament: { name: 'Jet Black', material: 'ASA', color_hex: '1b1b1b', vendor: { name: 'Prusament' } },
    },
    12: {
      id: 12,
      remaining_weight: 420,
      initial_weight: 1000,
      filament: { name: 'Signal Lime', material: 'ABS', color_hex: 'c5f76b', vendor: { name: 'Extrudr' } },
    },
  }

  const fakeFetch = async (url, init = {}) => {
    const u = String(url)
    if (u.includes('/printer/objects/list')) {
      return { ok: true, status: 200, json: async () => ({ result: { objects: ['toolchanger', 'extruder', 'extruder1', 'heater_bed', 'tool T0', 'tool T1'] } }) }
    }
    if (u.includes('/printer/objects/query')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          result: {
            status: tcChamberRaw({
              extruder2: undefined,
              'tool T2': undefined,
              configfile: {
                settings: {
                  toolchanger: {},
                  'tool T0': {},
                  'tool T1': {},
                  extruder: { max_temp: 300 },
                  extruder1: { max_temp: 300 },
                  heater_bed: { max_temp: 125 },
                },
              },
            }),
          },
        }),
      }
    }
    if (u.includes('/server/spoolman/status')) {
      return { ok: true, status: 200, json: async () => ({ result: { spoolman_connected: true, spool_id: globalSpoolId } }) }
    }
    if (u.includes('/server/spoolman/spool_id') && init.method === 'POST') {
      const parsed = JSON.parse(init.body)
      globalSpoolId = parsed.spool_id
      return { ok: true, status: 200, json: async () => ({ result: { spool_id: globalSpoolId } }) }
    }
    if (u.includes('/server/spoolman/proxy')) {
      const parsed = JSON.parse(init.body)
      const m = /^\/v1\/spool\/(\d+)$/.exec(parsed.path || '')
      if (m && spoolsById[Number(m[1])]) {
        return { ok: true, status: 200, json: async () => ({ result: spoolsById[Number(m[1])] }) }
      }
      return { ok: true, status: 200, json: async () => ({ result: Object.values(spoolsById) }) }
    }
    if (u.includes('/server/database/item') && (!init.method || init.method === 'GET')) {
      return { ok: true, status: 200, json: async () => ({ result: { value: toolSpoolsDb } }) }
    }
    if (u.includes('/server/database/item') && init.method === 'POST') {
      const parsed = JSON.parse(init.body)
      if (parsed.namespace === 'dockyard' && parsed.key === 'tool_spools') {
        toolSpoolsDb = parsed.value
      }
      return { ok: true, status: 200, json: async () => ({ result: { value: parsed.value } }) }
    }
    if (u.includes('/server/announcements/list')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          result: {
            entries: [
              { entry_id: 'moonraker-1', title: 'Update Notice', description: 'Check config', priority: 'high', dismissed: dismissedIds.includes('moonraker-1'), url: 'https://moonraker.readthedocs.io/' },
            ].filter(e => !e.dismissed),
          },
        }),
      }
    }
    if (u.includes('/server/announcements/dismiss') && init.method === 'POST') {
      const parsed = JSON.parse(init.body)
      dismissedIds.push(parsed.entry_id)
      return { ok: true, status: 200, json: async () => ({ result: { entry_id: parsed.entry_id } }) }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }

  const store = createSettingsStore({
    filePath: path.join(dir, 'settings.json'),
    env: {
      PRINTER_URL: 'http://127.0.0.1:7125',
      PRINTER_NAME: 'TC-D3',
    },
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
    // 1. Assign spool 12 to T1 (non-active tool -> should NOT overwrite globalSpoolId 7)
    const setT1 = await fetch(`${base}/api/spoolman/active`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json', 'X-Cockpit-Request': '1' },
      body: JSON.stringify({ tool: 1, spoolId: 12 }),
    })
    assert.equal(setT1.status, 200)
    assert.equal(toolSpoolsDb[1], 12)
    assert.equal(globalSpoolId, 7)

    // 2. /api/status exposes tool[1].spool and standby tool[1].material from Spoolman
    const statusRes = await fetch(`${base}/api/status`)
    assert.equal(statusRes.status, 200)
    const status = await statusRes.json()
    assert.equal(status.tools[1].spool?.id, 12)
    assert.equal(status.tools[1].material?.type, 'ABS')
    assert.equal(status.tools[1].material?.color, '#c5f76b')

    // 3. Assign spool 12 to T0 without live snapshot -> updates DB without clobbering globalSpoolId (7)
    const setT0 = await fetch(`${base}/api/spoolman/active`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json', 'X-Cockpit-Request': '1' },
      body: JSON.stringify({ tool: 0, spoolId: 12 }),
    })
    assert.equal(setT0.status, 200)
    assert.equal(toolSpoolsDb[0], 12)
    assert.equal(globalSpoolId, 7)

    // 3b. Direct syncGlobal: true for active tool DOES change globalSpoolId (7 -> 12), and global POST changes it back (12 -> 7)
    await setToolSpoolmanSpool('http://127.0.0.1:7125', 0, 12, fakeFetch, { syncGlobal: true })
    assert.equal(globalSpoolId, 12)
    const setGlobal = await fetch(`${base}/api/spoolman/active`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json', 'X-Cockpit-Request': '1' },
      body: JSON.stringify({ spoolId: 7 }),
    })
    assert.equal(setGlobal.status, 200)
    assert.equal(globalSpoolId, 7)

    // 4. Announcements list + CSRF check + dismiss
    const annList = await fetch(`${base}/api/system/announcements`)
    assert.equal(annList.status, 200)
    const annJson = await annList.json()
    assert.equal(annJson.available, true)
    assert.equal(annJson.entries.length, 1)
    assert.equal(annJson.entries[0].entryId, 'moonraker-1')

    const annCsrfFail = await fetch(`${base}/api/system/announcements`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entryId: 'moonraker-1' }),
    })
    assert.equal(annCsrfFail.status, 403)

    const annDismiss = await fetch(`${base}/api/system/announcements`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json', 'X-Cockpit-Request': '1' },
      body: JSON.stringify({ entryId: 'moonraker-1' }),
    })
    assert.equal(annDismiss.status, 200)
    assert.deepEqual(dismissedIds, ['moonraker-1'])
  } finally {
    runtime.closeLiveFeed()
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})
