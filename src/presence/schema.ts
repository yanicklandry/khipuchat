// DDL-only (D6): the device_locations table and its index, applied once by the schema
// registry at initDb. Imports nothing but the database type.
import type Database from 'better-sqlite3-multiple-ciphers'

/** Idempotent. No queries, no data writes. Times are unix seconds (D8). */
export function applyPresenceSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_locations (
      id            INTEGER PRIMARY KEY,
      device        TEXT    NOT NULL CHECK (device IN ('phone', 'laptop')),
      lat           REAL    NOT NULL,
      lon           REAL    NOT NULL,
      accuracy_m    REAL,
      at            INTEGER NOT NULL,
      received_at   INTEGER NOT NULL,
      source        TEXT    NOT NULL CHECK (source IN ('owntracks', 'report', 'laptop-agent')),
      source_device TEXT,
      tz            TEXT,
      UNIQUE (device, source, at)
    );
    CREATE INDEX IF NOT EXISTS idx_device_locations_device_at ON device_locations (device, at DESC);
  `)
}
