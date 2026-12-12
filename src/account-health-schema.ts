/**
 * DDL-only schema module of slack-all-workspaces for the shared account health table
 * (decision D6, registry entry 'slack-all-workspaces:account-health'). Imports nothing
 * but the better-sqlite3 type. changed_at and checked_at are unix seconds (D8).
 */
import type Database from 'better-sqlite3-multiple-ciphers'

export function applyAccountHealthSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS account_health (
      platform    TEXT    NOT NULL,
      account     TEXT    NOT NULL,
      status      TEXT    NOT NULL,
      reason      TEXT,
      detail      TEXT,
      fingerprint TEXT,
      changed_at  INTEGER NOT NULL, -- unix seconds
      checked_at  INTEGER NOT NULL, -- unix seconds
      seq         INTEGER NOT NULL UNIQUE,
      PRIMARY KEY (platform, account)
    );
  `)
}
