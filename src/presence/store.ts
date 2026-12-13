// Reads and writes device_locations (created by schema.ts through the schema registry).
// Each write keeps only the allowed fields and prunes that role in the same transaction.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { PresenceConfig } from './config'
import { DEVICE_ROLES, type DeviceRole, type NewFix, type PresenceSource, type StoredFix } from './types'

export type RecordResult =
  /** kept: false when the fix was older than the newest maxCount and pruned at once */
  | { readonly recorded: true; readonly pruned: number; readonly kept: boolean }
  | { readonly recorded: false; readonly reason: 'duplicate' }

interface Row {
  id: number
  device: DeviceRole
  lat: number
  lon: number
  accuracy_m: number | null
  at: number
  received_at: number
  source: PresenceSource
  source_device: string | null
  tz: string | null
}

const COLUMNS = 'id, device, lat, lon, accuracy_m, at, received_at, source, source_device, tz'

const toFix = (row: Row): StoredFix => ({
  id: row.id,
  device: row.device,
  lat: row.lat,
  lon: row.lon,
  accuracy_m: row.accuracy_m,
  at: row.at,
  received_at: row.received_at,
  source: row.source,
  source_device: row.source_device,
  tz: row.tz,
})

/** INSERT OR IGNORE then prune that role, in one transaction (5.2). */
export function recordFix(
  db: Database.Database,
  fix: NewFix,
  retention: PresenceConfig['retention'],
  nowS: number,
): RecordResult {
  const run = db.transaction((): RecordResult => {
    // Named fields only: nothing else from a payload can reach the table (5.3).
    const inserted = db
      .prepare(
        `INSERT OR IGNORE INTO device_locations (device, lat, lon, accuracy_m, at, received_at, source, source_device, tz)
         VALUES (@device, @lat, @lon, @accuracy_m, @at, @received_at, @source, @source_device, @tz)`,
      )
      .run({
        device: fix.device,
        lat: fix.lat,
        lon: fix.lon,
        accuracy_m: fix.accuracy_m,
        at: fix.at,
        received_at: fix.received_at,
        source: fix.source,
        source_device: fix.source_device,
        tz: fix.tz,
      })
    if (inserted.changes === 0) return { recorded: false, reason: 'duplicate' }

    // The age limit holds for every role, so a device that went silent does not keep its history (5.1).
    const old = pruneExpired(db, retention, nowS)
    const extra = db
      .prepare(
        `DELETE FROM device_locations WHERE device = ? AND id NOT IN (
           SELECT id FROM device_locations WHERE device = ? ORDER BY at DESC, id DESC LIMIT ?
         )`,
      )
      .run(fix.device, fix.device, retention.maxCount).changes
    const kept = db.prepare('SELECT 1 FROM device_locations WHERE id = ?').get(inserted.lastInsertRowid) !== undefined
    return { recorded: true, pruned: old + extra, kept }
  })
  return run()
}

/** Deletes every fix older than the age limit, whatever its role; returns the count. */
export function pruneExpired(db: Database.Database, retention: PresenceConfig['retention'], nowS: number): number {
  return db.prepare('DELETE FROM device_locations WHERE at < ?').run(nowS - retention.maxAgeS).changes
}

/** Fix with the greatest `at` per role (ties: greatest id). Read-only (5.4). */
export function latestFixes(db: Database.Database): Readonly<Record<DeviceRole, StoredFix | null>> {
  const stmt = db.prepare(`SELECT ${COLUMNS} FROM device_locations WHERE device = ? ORDER BY at DESC, id DESC LIMIT 1`)
  const read = (role: DeviceRole): StoredFix | null => {
    const row = stmt.get(role) as Row | undefined
    return row ? toFix(row) : null
  }
  return { phone: read('phone'), laptop: read('laptop') }
}

export function countFixes(db: Database.Database): Readonly<Record<DeviceRole, number>> {
  const counts: Record<DeviceRole, number> = { phone: 0, laptop: 0 }
  const rows = db.prepare('SELECT device, COUNT(*) AS n FROM device_locations GROUP BY device').all() as {
    device: DeviceRole
    n: number
  }[]
  for (const row of rows) if (DEVICE_ROLES.includes(row.device)) counts[row.device] = row.n
  return counts
}

/** Deletes every stored fix; returns the number of rows deleted (5.5). */
export function forgetAll(db: Database.Database): number {
  return db.prepare('DELETE FROM device_locations').run().changes
}
