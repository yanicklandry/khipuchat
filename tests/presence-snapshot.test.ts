import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { DEFAULT_PRESENCE_CONFIG, type PresenceConfig } from '../src/presence/config'
import { distanceMeters } from '../src/presence/geo'
import { applyPresenceSchema } from '../src/presence/schema'
import { computeSnapshot, getPresence } from '../src/presence/snapshot'
import { countFixes, recordFix } from '../src/presence/store'
import { PresenceConfigError, type DeviceRole, type StoredFix } from '../src/presence/types'

const NOW = 1_800_000_000
const BASE = { lat: 10, lon: 20 }
const cfg: PresenceConfig = {
  ...DEFAULT_PRESENCE_CONFIG,
  places: [
    { name: 'base', lat: BASE.lat, lon: BASE.lon, radius_m: 300, tz: 'Africa/Ndjamena' },
    { name: 'outpost', lat: 10.1, lon: 20, radius_m: 300, tz: null },
  ],
}

// About 111 m per 0.001 degree of latitude.
const fixOf = (device: DeviceRole, over: Partial<StoredFix> = {}): StoredFix => ({
  id: device === 'phone' ? 1 : 2,
  device,
  lat: BASE.lat,
  lon: BASE.lon,
  accuracy_m: 20,
  at: NOW - 60,
  received_at: NOW - 59,
  source: device === 'phone' ? 'owntracks' : 'laptop-agent',
  source_device: null,
  tz: null,
  ...over,
})

const snap = (phone: StoredFix | null, laptop: StoredFix | null, config = cfg) =>
  computeSnapshot({ fixes: { phone, laptop }, config, nowS: NOW, serverTz: 'UTC' })

describe('computeSnapshot', () => {
  it('reports together within threshold plus combined accuracy (6.1)', () => {
    const s = snap(fixOf('phone'), fixOf('laptop', { lat: BASE.lat + 0.002 }))
    expect(s.distance_m).toBe(Math.round(distanceMeters(BASE, { lat: BASE.lat + 0.002, lon: BASE.lon })))
    expect(s.together).toBe(true)
    expect(s.unknown_reasons).toEqual([])
    expect(s.stale).toEqual([])
  })

  it('uses the combined accuracy as slack: 230 m apart with 20 + 20 m is together, 250 m is apart', () => {
    expect(snap(fixOf('phone'), fixOf('laptop', { lat: BASE.lat + 230 / 111_195 })).together).toBe(true)
    expect(snap(fixOf('phone'), fixOf('laptop', { lat: BASE.lat + 250 / 111_195 })).together).toBe(false)
  })

  it('counts a missing accuracy as 100 m (6.4)', () => {
    const laptop = fixOf('laptop', { lat: BASE.lat + 300 / 111_195, accuracy_m: null })
    expect(snap(fixOf('phone'), laptop).together).toBe(true)
    expect(snap(fixOf('phone'), { ...laptop, accuracy_m: 20 }).together).toBe(false)
  })

  it('reports apart beyond the threshold', () => {
    const s = snap(fixOf('phone'), fixOf('laptop', { lat: 10.1 }))
    expect(s.together).toBe(false)
    expect(s.place).toBe('base')
    expect(s.laptop?.place).toBe('outpost')
  })

  it('lists missing and stale reasons in order (6.2)', () => {
    expect(snap(null, null).unknown_reasons).toEqual(['phone_missing', 'laptop_missing'])
    const stalePhone = fixOf('phone', { at: NOW - 180 * 60 - 1 })
    const staleLaptop = fixOf('laptop', { at: NOW - 30 * 60 - 1 })
    const s = snap(stalePhone, staleLaptop)
    expect(s.together).toBe('unknown')
    expect(s.unknown_reasons).toEqual(['phone_stale', 'laptop_stale'])
    expect(s.stale).toEqual(['phone', 'laptop'])
    expect(snap(null, staleLaptop).unknown_reasons).toEqual(['phone_missing', 'laptop_stale'])
  })

  it('treats exactly the staleness limit as fresh', () => {
    expect(snap(fixOf('phone', { at: NOW - 180 * 60 }), fixOf('laptop', { at: NOW - 30 * 60 })).together).toBe(true)
  })

  it('reports unknown when the combined accuracy is above the maximum (6.3)', () => {
    const s = snap(fixOf('phone', { accuracy_m: 600 }), fixOf('laptop', { accuracy_m: 401 }))
    expect(s.together).toBe('unknown')
    expect(s.unknown_reasons).toEqual(['accuracy_too_low'])
    expect(snap(fixOf('phone', { accuracy_m: 600 }), fixOf('laptop', { accuracy_m: 400 })).together).toBe(true)
  })

  it('still reports the distance for stale fixes (6.5)', () => {
    const s = snap(fixOf('phone', { at: NOW - 86_400 }), fixOf('laptop', { lat: 10.01 }))
    expect(s.together).toBe('unknown')
    expect(s.distance_m).toBe(Math.round(distanceMeters(BASE, { lat: 10.01, lon: 20 })))
  })

  it('takes the user place from the phone if fresh, else the laptop if fresh (7.2)', () => {
    const laptopAtOutpost = fixOf('laptop', { lat: 10.1 })
    expect(snap(fixOf('phone'), laptopAtOutpost).place).toBe('base')
    expect(snap(fixOf('phone', { at: NOW - 86_400 }), laptopAtOutpost).place).toBe('outpost')
    expect(snap(fixOf('phone', { at: NOW - 86_400 }), { ...laptopAtOutpost, at: NOW - 86_400 }).place).toBeNull()
  })

  it('takes local time from the place, then the freshest fix timezone, then config, then server (7.3)', () => {
    expect(snap(fixOf('phone'), null).local_time).toMatchObject({ timezone: 'Africa/Ndjamena', source: 'place' })
    const away = { lat: 30, lon: 40 }
    expect(snap(fixOf('phone', { ...away, tz: 'Asia/Tokyo', at: NOW - 100 }), fixOf('laptop', { ...away, tz: 'Europe/Paris', at: NOW - 50 })).local_time)
      .toMatchObject({ timezone: 'Europe/Paris', source: 'report' })
    expect(snap(fixOf('phone', away), null, { ...cfg, defaultTimeZone: 'Asia/Tokyo' }).local_time).toMatchObject({ source: 'config' })
    expect(snap(fixOf('phone', away), null).local_time).toMatchObject({ timezone: 'UTC', source: 'server' })
  })

  it('answers normally with no fixes (8.4)', () => {
    const s = snap(null, null)
    expect(s).toMatchObject({
      computed_at: NOW,
      together: 'unknown',
      unknown_reasons: ['phone_missing', 'laptop_missing'],
      distance_m: null,
      place: null,
      phone: null,
      laptop: null,
      stale: [],
      thresholds: cfg.thresholds,
    })
  })

  it('floors the device age at 0 for a fix slightly in the future', () => {
    expect(snap(fixOf('phone', { at: NOW + 100 }), null).phone?.age_s).toBe(0)
  })
})

describe('getPresence', () => {
  const RET = { maxCount: 1000, maxAgeS: 7 * 86_400 }

  it('reads the store without writing and computes within 50 ms for 1000 fixes (8.5, 10.2)', () => {
    const db = new Database(':memory:')
    applyPresenceSchema(db)
    for (let i = 0; i < 500; i++) {
      recordFix(db, { ...fixOf('phone', { at: NOW - i * 60 }) }, RET, NOW)
      recordFix(db, { ...fixOf('laptop', { at: NOW - i * 60 }) }, RET, NOW)
    }
    expect(countFixes(db)).toEqual({ phone: 500, laptop: 500 })
    const before = db.prepare('SELECT COUNT(*) AS n, MAX(id) AS m FROM device_locations').get()
    getPresence(db, { config: cfg, now: () => new Date(NOW * 1000) }) // warm the statement cache
    const t0 = performance.now()
    const s = getPresence(db, { config: cfg, now: () => new Date(NOW * 1000) })
    expect(performance.now() - t0).toBeLessThan(50)
    expect(s.together).toBe(true)
    expect(s.phone?.at).toBe(NOW)
    expect(db.prepare('SELECT COUNT(*) AS n, MAX(id) AS m FROM device_locations').get()).toEqual(before)
  })

  it('resolves the config from the given env and throws on an invalid one', () => {
    const db = new Database(':memory:')
    applyPresenceSchema(db)
    expect(getPresence(db, { env: { KHIPU_PRESENCE_TOGETHER_M: '500' } }).thresholds.together_distance_m).toBe(500)
    expect(() => getPresence(db, { env: { KHIPU_PRESENCE_TOGETHER_M: 'x' } })).toThrow(PresenceConfigError)
  })
})
