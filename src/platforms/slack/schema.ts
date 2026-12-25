/**
 * DDL-only schema module of slack-all-workspaces for the Slack-internal tables
 * (decision D6, registry entry 'slack-all-workspaces:slack'). Imports nothing but the
 * better-sqlite3 type. Time units are labelled per column (D8): verified_at and
 * last_polled_at are epoch milliseconds, last_activity_at is unix seconds.
 * No secrets are stored: only a credential fingerprint.
 */
import type Database from 'better-sqlite3-multiple-ciphers'

export function applySlackSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS slack_accounts (
      account       TEXT    PRIMARY KEY,
      team_id       TEXT    NOT NULL,
      team_name     TEXT    NOT NULL,
      team_url      TEXT    NOT NULL,
      user_id       TEXT    NOT NULL,
      user_name     TEXT    NOT NULL,
      enterprise_id TEXT,
      backend       TEXT    NOT NULL CHECK (backend IN ('session', 'app')),
      fingerprint   TEXT    NOT NULL,
      verified_at   INTEGER NOT NULL -- epoch ms
    );
    CREATE INDEX IF NOT EXISTS idx_slack_accounts_team ON slack_accounts(team_id);

    CREATE TABLE IF NOT EXISTS slack_channel_state (
      account            TEXT    NOT NULL,
      channel_id         TEXT    NOT NULL,
      chat_id            INTEGER NOT NULL,
      cursor_ts          TEXT,
      last_activity_ts   TEXT,
      last_polled_at     INTEGER, -- epoch ms
      backfill_before_ts TEXT,
      backfill_done      INTEGER NOT NULL DEFAULT 0,
      member             INTEGER NOT NULL DEFAULT 1,
      -- a read newer than cursor_ts that stopped early stored [pending_low_ts, pending_high_ts]
      pending_low_ts     TEXT,
      pending_high_ts    TEXT,
      PRIMARY KEY (account, channel_id)
    );

    CREATE TABLE IF NOT EXISTS slack_threads (
      account          TEXT    NOT NULL,
      channel_id       TEXT    NOT NULL,
      thread_ts        TEXT    NOT NULL,
      latest_reply_ts  TEXT,
      fetched_reply_ts TEXT,
      last_activity_at INTEGER NOT NULL, -- unix seconds
      PRIMARY KEY (account, channel_id, thread_ts)
    );
    CREATE INDEX IF NOT EXISTS idx_slack_threads_activity ON slack_threads(account, channel_id, last_activity_at);

    -- Late-reply scan of a conversation's recent parents (revision 2026-12-15).
    CREATE TABLE IF NOT EXISTS slack_thread_scan (
      account     TEXT    NOT NULL,
      channel_id  TEXT    NOT NULL,
      -- replies at or before this ts (the read before the first scan) were missed history
      baseline_ts TEXT    NOT NULL,
      -- resume position of the pass through older pages; NULL => no pass in progress
      before_ts   TEXT,
      scanned_at  INTEGER, -- epoch ms of the last read of the window's newest page
      PRIMARY KEY (account, channel_id)
    );

    -- Reads that keep failing (skips.ts): deleted when the same read works again.
    CREATE TABLE IF NOT EXISTS slack_skips (
      account         TEXT    NOT NULL,
      channel_id      TEXT    NOT NULL,
      stage           TEXT    NOT NULL, -- 'read' | 'history' | 'scan' | 'scan_older'
      failures        INTEGER NOT NULL, -- in a row
      first_failed_at INTEGER NOT NULL, -- unix seconds
      last_failed_at  INTEGER NOT NULL, -- unix seconds
      reason          TEXT    NOT NULL,
      PRIMARY KEY (account, channel_id, stage)
    );
  `)
}
