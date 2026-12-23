import { describe, it, expect, beforeEach } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { initDb } from '../src/db'
import { SCHEMA_MODULES } from '../src/schema-registry'
import { applyPresenceSchema } from '../src/presence/schema'
import { countFixes, forgetAll, latestFixes, recordFix } from '../src/presence/store'
import type { NewFix } from '../src/presence/types'

const NOW = 1_800_000_000
const RETENTION = { maxCount: 3, maxAgeS: 7 * 86_400 }

const fix = (over: Partial<NewFix> = {}): NewFix => ({
  device: 'phone',
  lat: 10,
  lon: 20,
  accuracy_m: 10,
  at: NOW - 60,
  received_at: NOW,
  source: 'owntracks',
  source_device: 'p1',
  tz: null,
  ...over,
})

let db: Database.Database

beforeEach(() => {
  db = new Database(':memory:')
  applyPresenceSchema(db)
})

describe('presence schema', () => {
  it('is created through archive initialisation via the registry entry (D6)', () => {
    // Canonical order (D15): after message-events and slack, before triage, notifier, action-runner (then failing-chat-quarantine and facebook-direct).
    const names = SCHEMA_MODULES.map((m) => m.name)
    const presence = names.indexOf('presence-context')
    expect(presence).toBeGreaterThan(names.indexOf('message-events'))
    expect(names.slice(presence + 1).every((n) => /^(triage-agent|notifier|action-runner|failing-chat-quarantine|facebook-direct)\b/.test(n))).toBe(true)
    expect(SCHEMA_MODULES.find((m) => m.name === 'presence-context')?.apply).toBe(applyPresenceSchema)
    const archive = initDb(':memory:')
    const table = archive.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'device_locations'").get()
    expect(table).toEqual({ name: 'device_locations' })
  })

  it('is idempotent', () => {
    expect(() => applyPresenceSchema(db)).not.toThrow()
  })

  it('imports nothing but types', () => {
    const text = fs.readFileSync(path.join(__dirname, '..', 'src', 'presence', 'schema.ts'), 'utf8')
    const imports = text.split('\n').filter((line) => /^\s*import\b/.test(line))
    expect(imports).toEqual(["import type Database from 'better-sqlite3-multiple-ciphers'"])
  })

  it('rejects a role or source outside the allowed set', () => {
    const insert = db.prepare('INSERT INTO device_locations (device, lat, lon, at, received_at, source) VALUES (?, 1, 1, 1, 1, ?)')
    expect(() => insert.run('watch', 'report')).toThrow()
    expect(() => insert.run('phone', 'gps')).toThrow()
  })
})

describe('recordFix', () => {
  it('stores a fix and ignores a duplicate device, source and fix time (1.5, 2.5)', () => {
    expect(recordFix(db, fix(), RETENTION, NOW)).toEqual({ recorded: true, pruned: 0, kept: true })
    expect(recordFix(db, fix({ lat: 11 }), RETENTION, NOW)).toEqual({ recorded: false, reason: 'duplicate' })
    expect(recordFix(db, fix({ source: 'report' }), RETENTION, NOW)).toEqual({ recorded: true, pruned: 0, kept: true })
    expect(countFixes(db)).toEqual({ phone: 2, laptop: 0 })
  })

  it('stores exactly the allowed columns (5.3)', () => {
    recordFix(db, { ...fix(), battery: 50, ssid: 'x' } as NewFix, RETENTION, NOW)
    const columns = (db.prepare('PRAGMA table_info(device_locations)').all() as { name: string }[]).map((c) => c.name)
    expect(columns).toEqual(['id', 'device', 'lat', 'lon', 'accuracy_m', 'at', 'received_at', 'source', 'source_device', 'tz'])
  })

  it('prunes beyond the count, only for the inserted role (5.1, 5.2)', () => {
    for (let i = 0; i < 3; i++) recordFix(db, fix({ device: 'laptop', at: NOW - 1000 + i }), RETENTION, NOW)
    for (let i = 0; i < 3; i++) recordFix(db, fix({ at: NOW - 500 + i }), RETENTION, NOW)
    expect(recordFix(db, fix({ at: NOW - 10 }), RETENTION, NOW)).toEqual({ recorded: true, pruned: 1, kept: true })
    expect(countFixes(db)).toEqual({ phone: 3, laptop: 3 })
    const ats = (db.prepare("SELECT at FROM device_locations WHERE device = 'phone' ORDER BY at").all() as { at: number }[]).map((r) => r.at)
    expect(ats).toEqual([NOW - 499, NOW - 498, NOW - 10])
  })

  it('reports a late fix older than the newest maxCount as not kept', () => {
    for (let i = 0; i < 3; i++) recordFix(db, fix({ at: NOW - 100 + i }), RETENTION, NOW)
    expect(recordFix(db, fix({ at: NOW - 1000 }), RETENTION, NOW)).toEqual({ recorded: true, pruned: 1, kept: false })
  })

  it('prunes fixes older than the age limit for every role (5.1)', () => {
    db.prepare("INSERT INTO device_locations (device, lat, lon, at, received_at, source) VALUES ('phone', 1, 1, ?, ?, 'report')").run(NOW - 8 * 86_400, NOW)
    db.prepare("INSERT INTO device_locations (device, lat, lon, at, received_at, source) VALUES ('laptop', 1, 1, ?, ?, 'report')").run(NOW - 8 * 86_400, NOW)
    expect(recordFix(db, fix(), RETENTION, NOW)).toEqual({ recorded: true, pruned: 2, kept: true })
    expect(countFixes(db)).toEqual({ phone: 1, laptop: 0 })
  })
})

describe('latestFixes', () => {
  it('returns null per role on an empty table', () => {
    expect(latestFixes(db)).toEqual({ phone: null, laptop: null })
  })

  it('picks the greatest fix time whatever the arrival order (5.4)', () => {
    recordFix(db, fix({ at: NOW - 10, lat: 1 }), RETENTION, NOW)
    recordFix(db, fix({ at: NOW - 100, lat: 2 }), RETENTION, NOW)
    recordFix(db, fix({ device: 'laptop', at: NOW - 5, lat: 3, source: 'laptop-agent', tz: 'UTC' }), RETENTION, NOW)
    const latest = latestFixes(db)
    expect(latest.phone).toMatchObject({ lat: 1, at: NOW - 10 })
    expect(latest.laptop).toMatchObject({ lat: 3, source: 'laptop-agent', tz: 'UTC' })
  })
})

describe('forgetAll', () => {
  it('deletes every fix and returns the count (5.5)', () => {
    recordFix(db, fix(), RETENTION, NOW)
    recordFix(db, fix({ device: 'laptop' }), RETENTION, NOW)
    expect(forgetAll(db)).toBe(2)
    expect(forgetAll(db)).toBe(0)
    expect(countFixes(db)).toEqual({ phone: 0, laptop: 0 })
  })
})
