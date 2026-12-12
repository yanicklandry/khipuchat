/**
 * DDL-only schema module of the message-events spec, first entry of SCHEMA_MODULES.
 * Imports nothing but the better-sqlite3 type; only idempotent CREATE statements.
 * Every time column is unix seconds (decision D8).
 */
import type Database from 'better-sqlite3-multiple-ciphers'

export function applyEventSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS message_events (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id        INTEGER NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
      platform          TEXT    NOT NULL,
      account           TEXT    NOT NULL,
      chat_id           INTEGER NOT NULL,
      message_timestamp INTEGER NOT NULL,
      origin            TEXT    NOT NULL CHECK (origin IN ('live', 'backfill')),
      created_at        INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_message_events_created_at ON message_events(created_at);

    CREATE TABLE IF NOT EXISTS consumer_cursors (
      consumer      TEXT    NOT NULL PRIMARY KEY,
      last_event_id INTEGER NOT NULL DEFAULT 0,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    );
  `)
}
