/**
 * Tables that tie Facebook live capture to the export import. Additive.
 *
 * facebook_live_links: which live id and which exported id are the same thing. kind 'thread': a live 1:1 thread id => the exported chat's
 * external id. kind 'message': "<thread id>/<message id>" => the exported
 * message's external id (only one of the two is stored). One export id answers to one live id only.
 *
 * facebook_imports: a row while an export import runs, `beat_at` (unix seconds)
 * refreshed all along; it stays when the import
 * was interrupted, because the archive may then hold only some of the chats.
 */

import type Database from 'better-sqlite3-multiple-ciphers'

export function applyFacebookLiveLinksSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS facebook_live_links (
      account   TEXT NOT NULL,
      kind      TEXT NOT NULL CHECK (kind IN ('thread', 'message')),
      live_id   TEXT NOT NULL,
      export_id TEXT NOT NULL,
      PRIMARY KEY (account, kind, live_id),
      UNIQUE (account, kind, export_id)
    );
    CREATE TABLE IF NOT EXISTS facebook_imports (
      account    TEXT PRIMARY KEY,
      run_id     TEXT NOT NULL,
      beat_at    INTEGER NOT NULL
    );
  `)
}
