/**
 * DDL-only schema module of the failing-chat-quarantine spec, last entry of SCHEMA_MODULES.
 * Imports nothing but the better-sqlite3 type; only idempotent CREATE statements.
 * Every time column is unix seconds (decision D8).
 *
 * One row per chat that failed an incremental sync (or a Signal or Telegram full sync) and has not yet been fetched
 * successfully twice since. `since_at` is the chat's own sync position: a chat with a
 * row is always read from the earlier of the account sync time and `since_at`, so a
 * quarantined chat that recovers gets the window it missed.
 */
import type Database from 'better-sqlite3-multiple-ciphers'

export function applyChatQuarantineSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_sync_failures (
      platform             TEXT    NOT NULL,
      account              TEXT    NOT NULL,
      chat_external_id     TEXT    NOT NULL,
      chat_label           TEXT    NOT NULL,
      consecutive_failures INTEGER NOT NULL,
      first_failed_at      INTEGER,
      last_attempt_at      INTEGER NOT NULL,
      last_error           TEXT,
      since_at             INTEGER NOT NULL,
      quarantined_at       INTEGER,
      updated_at           INTEGER NOT NULL,
      PRIMARY KEY (platform, account, chat_external_id)
    );
  `)
}
