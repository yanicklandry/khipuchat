// DDL-only module for the triage tables (decision D6), listed in src/schema-registry.ts.
// Imports nothing but the better-sqlite3 type. Times are unix seconds (decision D8).
import type Database from 'better-sqlite3-multiple-ciphers'

export function applyTriageSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS triage_decisions (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      kind              TEXT    NOT NULL CHECK (kind IN ('event', 'replay')),
      event_id          INTEGER,
      message_id        INTEGER NOT NULL,
      replay_of         INTEGER,
      outcome           TEXT    NOT NULL CHECK (outcome IN ('skipped', 'rule', 'llm', 'fallback')),
      skip_reason       TEXT,
      rule_id           TEXT,
      policy            TEXT    CHECK (policy IN ('skip', 'llm', 'always-notify')),
      important         INTEGER NOT NULL CHECK (important IN (0, 1)),
      urgency           TEXT    NOT NULL CHECK (urgency IN ('low', 'normal', 'high', 'critical')),
      reason            TEXT    NOT NULL,
      summary           TEXT    NOT NULL,
      action_id         TEXT,
      action_params     TEXT,
      presence_json     TEXT,
      llm_provider      TEXT,
      llm_model         TEXT,
      llm_destination   TEXT,
      llm_attempts      INTEGER,
      prompt_tokens     INTEGER,
      completion_tokens INTEGER,
      llm_raw           TEXT,
      failure           TEXT,
      latency_ms        INTEGER NOT NULL,
      rules_version     TEXT    NOT NULL,
      prompt_version    TEXT,
      notes             TEXT    NOT NULL DEFAULT '[]',
      feedback          TEXT    CHECK (feedback IN ('not_important', 'important')),
      feedback_source   TEXT    CHECK (feedback_source IN ('notifier', 'cli')),
      feedback_at       INTEGER,
      created_at        INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_triage_decisions_event ON triage_decisions(event_id) WHERE kind = 'event';
    CREATE INDEX IF NOT EXISTS idx_triage_decisions_message ON triage_decisions(message_id);
    CREATE INDEX IF NOT EXISTS idx_triage_decisions_created ON triage_decisions(created_at);

    CREATE TABLE IF NOT EXISTS triage_verdict_cursors (
      consumer         TEXT    NOT NULL PRIMARY KEY,
      last_decision_id INTEGER NOT NULL DEFAULT 0,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL
    );
  `)
}
