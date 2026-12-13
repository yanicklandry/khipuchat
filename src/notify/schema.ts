// DDL only (D6): the five notifier tables and their indexes, idempotent. Registered once in
// SCHEMA_MODULES (src/schema-registry.ts). Imports nothing but the better-sqlite3 type.
// Times are unix seconds (D8).
import type Database from 'better-sqlite3-multiple-ciphers'

const DDL = `
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('verdict','health','request','summary','test')),
  source_ref TEXT NOT NULL UNIQUE,
  decision_id INTEGER, origin TEXT,
  urgency TEXT NOT NULL CHECK (urgency IN ('low','normal','high','critical')),
  collapse_key TEXT NOT NULL, dedupe_hash TEXT NOT NULL,
  content_json TEXT NOT NULL, approval_json TEXT, open_url TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending','deferred','queued','sending','sent','failed','suppressed','merged')),
  status_reason TEXT, bucket TEXT, release_at INTEGER, released INTEGER NOT NULL DEFAULT 0, summary_id INTEGER,
  presence_state TEXT CHECK (presence_state IN ('together','apart','unknown')),
  route_json TEXT, route_pos INTEGER NOT NULL DEFAULT 0,
  target_id TEXT, channel TEXT CHECK (channel IN ('ntfy','pushover','telegram')),
  attempts INTEGER NOT NULL DEFAULT 0, target_attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER,
  provider_ref TEXT, rendered_title TEXT, rendered_body TEXT,
  action_taken TEXT CHECK (action_taken IN ('not_important','do_it')),
  acked_at INTEGER, ack_via TEXT CHECK (ack_via IN ('ntfy','page','telegram','pushover')),
  followup TEXT CHECK (followup IN ('receipt','cancel')),
  created_at INTEGER NOT NULL, due_at INTEGER NOT NULL, sent_at INTEGER, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notifications_status ON notifications(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_notifications_collapse ON notifications(collapse_key, due_at);
CREATE INDEX IF NOT EXISTS idx_notifications_bucket ON notifications(bucket, release_at) WHERE status = 'deferred';
CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at);

CREATE TABLE IF NOT EXISTS notify_callbacks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  notification_id INTEGER NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  nonce_hash TEXT NOT NULL UNIQUE,
  via TEXT NOT NULL CHECK (via IN ('link','telegram')),
  actions TEXT NOT NULL,
  expires_at INTEGER NOT NULL, used_at INTEGER, used_action TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notify_callbacks_notification ON notify_callbacks(notification_id);

CREATE TABLE IF NOT EXISTS notify_approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  notification_id INTEGER NOT NULL UNIQUE,
  decision_id INTEGER, request_origin TEXT, request_key TEXT,
  action_id TEXT NOT NULL, params_json TEXT NOT NULL,
  approved_at INTEGER NOT NULL,
  approved_via TEXT NOT NULL CHECK (approved_via IN ('ntfy','page','telegram'))
);
CREATE TABLE IF NOT EXISTS notify_approval_cursors (
  consumer TEXT NOT NULL PRIMARY KEY, last_approval_id INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notify_state (key TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
`

export function applyNotifySchema(db: Database.Database): void {
  db.exec(DDL)
}
