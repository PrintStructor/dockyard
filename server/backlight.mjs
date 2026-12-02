import { readdir, readFile, writeFile, access } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import path from 'node:path'

const DEFAULT_BACKLIGHT_ROOT = '/sys/class/backlight'

export function createBacklightController({ rootDir = DEFAULT_BACKLIGHT_ROOT } = {}) {
  let lastNonZeroBrightness = 80

  async function findDevice() {
    let entries
    try {
      entries = await readdir(rootDir)
    } catch {
      return null
    }
    const sorted = entries.filter(name => name && !name.startsWith('.')).sort()
    for (const name of sorted) {
      const dir = path.join(rootDir, name)
      try {
        const rawMax = await readFile(path.join(dir, 'max_brightness'), 'utf8')
        const max = Number.parseInt(rawMax.trim(), 10)
        if (!Number.isInteger(max) || max <= 0) continue
        const rawCur = await readFile(path.join(dir, 'brightness'), 'utf8')
        const raw = Number.parseInt(rawCur.trim(), 10)
        if (!Number.isInteger(raw) || raw < 0) continue

        let hasPowerFile = false
        let blPowerOff = false
        try {
          const rawPower = await readFile(path.join(dir, 'bl_power'), 'utf8')
          const pVal = Number.parseInt(rawPower.trim(), 10)
          if (Number.isInteger(pVal)) {
            hasPowerFile = true
            blPowerOff = pVal !== 0
          }
        } catch {
          // Optional sysfs file on some DSI drivers.
        }

        let writable = false
        try {
          await access(path.join(dir, 'brightness'), fsConstants.W_OK)
          writable = true
        } catch {
          writable = false
        }

        let blPowerWritable = false
        if (hasPowerFile) {
          try {
            await access(path.join(dir, 'bl_power'), fsConstants.W_OK)
            blPowerWritable = true
          } catch {
            blPowerWritable = false
          }
        }

        const power = blPowerOff || raw === 0 ? 'off' : 'on'
        const brightness = Math.max(0, Math.min(100, Math.round((raw / max) * 100)))
        if (brightness > 0) lastNonZeroBrightness = brightness

        return {
          device: name,
          dir,
          raw,
          max,
          brightness,
          power,
          hasPowerFile,
          blPowerWritable,
          writable,
        }
      } catch {
        // Try next backlight device.
      }
    }
    return null
  }

  async function getState() {
    const dev = await findDevice()
    if (!dev) {
      return {
        available: false,
        writable: false,
        device: null,
        brightness: null,
        raw: null,
        max: null,
        power: null,
      }
    }
    return {
      available: true,
      writable: dev.writable,
      blPowerWritable: dev.blPowerWritable,
      device: dev.device,
      brightness: dev.brightness,
      raw: dev.raw,
      max: dev.max,
      power: dev.power,
    }
  }

  async function setState({ brightness, power } = {}) {
    const dev = await findDevice()
    if (!dev) {
      return {
        available: false,
        writable: false,
        device: null,
        brightness: null,
        raw: null,
        max: null,
        power: null,
      }
    }
    if (!dev.writable) {
      const err = new Error('DSI-Backlight ist nicht beschreibbar (udev-Regel / video-Gruppe prüfen).')
      err.status = 403
      throw err
    }

    if (power !== undefined && power !== 'on' && power !== 'off') {
      const err = new Error('Ungültiger Backlight-Status (erlaubt: on oder off).')
      err.status = 400
      throw err
    }

    let targetPercent = brightness
    if (targetPercent !== undefined) {
      if (typeof targetPercent !== 'number' || !Number.isFinite(targetPercent) || targetPercent < 0 || targetPercent > 100) {
        const err = new Error('Helligkeit muss zwischen 0 und 100 % liegen.')
        err.status = 400
        throw err
      }
      targetPercent = Math.round(targetPercent)
    }

    if (power === 'off') {
      if (dev.brightness > 0) lastNonZeroBrightness = dev.brightness
      // Write brightness=0 AND bl_power=1 (best-effort) so both brightness-only panels
      // and Pi 5 / DSI panels that keep LED glowing at brightness=0 power down cleanly.
      await writeFile(path.join(dev.dir, 'brightness'), '0\n', 'utf8')
      if (dev.hasPowerFile) {
        try {
          await writeFile(path.join(dev.dir, 'bl_power'), '1\n', 'utf8')
        } catch {
          // Non-fatal if bl_power is read-only.
        }
      }
    } else {
      if (power === 'on' && dev.hasPowerFile) {
        try {
          await writeFile(path.join(dev.dir, 'bl_power'), '0\n', 'utf8')
        } catch {
          // Some panels make bl_power read-only; brightness write still wakes panel.
        }
      }
      if (targetPercent !== undefined) {
        const scaled = Math.round((targetPercent / 100) * dev.max)
        const nextRaw = targetPercent > 0 ? Math.max(1, Math.min(dev.max, scaled)) : 0
        if (targetPercent > 0) lastNonZeroBrightness = targetPercent
        await writeFile(path.join(dev.dir, 'brightness'), `${nextRaw}\n`, 'utf8')
      } else if (power === 'on' && dev.raw === 0) {
        const restorePercent = Math.max(10, lastNonZeroBrightness || 80)
        const nextRaw = Math.max(1, Math.min(dev.max, Math.round((restorePercent / 100) * dev.max)))
        await writeFile(path.join(dev.dir, 'brightness'), `${nextRaw}\n`, 'utf8')
      }
    }

    return getState()
  }

  return { getState, setState }
}

export const defaultBacklight = createBacklightController()
