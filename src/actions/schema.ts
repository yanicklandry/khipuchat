// DDL only (D6): the action_runs table, created by initDb through the schema registry.
// Imports nothing but the better-sqlite3 type. Unix seconds.
import type Database from 'better-sqlite3-multiple-ciphers'

export function applyActionsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS action_runs (
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      action_id              TEXT    NOT NULL,
      params_json            TEXT    NOT NULL,
      params_hash            TEXT    NOT NULL,
      source                 TEXT    NOT NULL CHECK (source IN ('verdict', 'approval', 'cli')),
      decision_id            INTEGER,
      decision_outcome       TEXT    CHECK (decision_outcome IN ('rule', 'llm', 'fallback')),
      approval_id            INTEGER UNIQUE,
      notification_id        INTEGER,
      policy                 TEXT    CHECK (policy IN ('ask-first', 'auto')),
      approved_by            TEXT    CHECK (approved_by IN ('auto', 'ntfy', 'page', 'telegram', 'cli')),
      approved_at            INTEGER,
      suggested_at           INTEGER,
      target_host            TEXT    NOT NULL CHECK (target_host IN ('server', 'laptop')),
      executor               TEXT,
      status                 TEXT    NOT NULL CHECK (status IN ('awaiting_approval', 'queued', 'running', 'succeeded', 'failed', 'timed_out', 'interrupted', 'rejected', 'skipped', 'expired', 'cancelled')),
      status_reason          TEXT,
      status_detail          TEXT,
      exit_code              INTEGER,
      timeout_s              INTEGER NOT NULL,
      queued_at              INTEGER,
      started_at             INTEGER,
      finished_at            INTEGER,
      duration_ms            INTEGER,
      stdout_tail            TEXT,
      stderr_tail            TEXT,
      result_url             TEXT,
      result_summary         TEXT,
      config_version         TEXT    NOT NULL,
      report_state           TEXT    NOT NULL DEFAULT 'none' CHECK (report_state IN ('none', 'pending', 'sent')),
      report_notification_id INTEGER,
      proc_pgid              INTEGER,
      proc_start             TEXT,
      created_at             INTEGER NOT NULL,
      updated_at             INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_action_runs_verdict ON action_runs(decision_id, action_id) WHERE source = 'verdict';
    CREATE INDEX IF NOT EXISTS idx_action_runs_decision ON action_runs(decision_id, action_id);
    CREATE INDEX IF NOT EXISTS idx_action_runs_status ON action_runs(status, target_host, queued_at);
    CREATE INDEX IF NOT EXISTS idx_action_runs_action ON action_runs(action_id, queued_at);
    CREATE INDEX IF NOT EXISTS idx_action_runs_report ON action_runs(report_state) WHERE report_state = 'pending';
    CREATE INDEX IF NOT EXISTS idx_action_runs_created ON action_runs(created_at);
  `)
  // Added after the first release: the command's process group and start identity (orphans.ts).
  const columns = new Set((db.pragma('table_info(action_runs)') as { name: string }[]).map((c) => c.name))
  if (!columns.has('proc_pgid')) db.exec('ALTER TABLE action_runs ADD COLUMN proc_pgid INTEGER')
  if (!columns.has('proc_start')) db.exec('ALTER TABLE action_runs ADD COLUMN proc_start TEXT')
}
