/**
 * Conversations the sync is skipping: one slack_skips row per conversation and kind of
 * read, deleted when that read works again. `khipu doctor` reads the rows. Imports
 * nothing but the better-sqlite3 type, so the read-only archive reader can use it.
 */
import type Database from 'better-sqlite3-multiple-ciphers'

/**
 * Each kind of read fails on its own: new messages keep arriving while the history import
 * fails. The late-reply scan has two reads, the newest page and the pass through older ones.
 */
export type SkipStage = 'read' | 'history' | 'scan' | 'scan_older'

export interface SlackSkip {
  readonly channelId: string
  /** the chat's name; null without a chat row */
  readonly name: string | null
  readonly stage: SkipStage
  /** failures in a row */
  readonly failures: number
  /** unix seconds */
  readonly firstFailedAt: number
  /** unix seconds */
  readonly lastFailedAt: number
  readonly reason: string
}

/** A conversation that was left is no longer read, so it is not being skipped. */
export const SELECT_SKIPS_SQL = `
  SELECT k.channel_id, c.name, k.stage, k.failures, k.first_failed_at, k.last_failed_at, k.reason
    FROM slack_skips k
    JOIN slack_channel_state s ON s.account = k.account AND s.channel_id = k.channel_id
    LEFT JOIN chats c ON c.id = s.chat_id
   WHERE k.account = ? AND s.member = 1
   ORDER BY k.first_failed_at, k.channel_id, k.stage
`

export interface SlackSkipRow {
  channel_id: string; name: string | null; stage: string; failures: number
  first_failed_at: number; last_failed_at: number; reason: string
}

export const toSkip = (r: SlackSkipRow): SlackSkip => ({
  channelId: r.channel_id, name: r.name, stage: r.stage as SkipStage, failures: r.failures,
  firstFailedAt: r.first_failed_at, lastFailedAt: r.last_failed_at, reason: r.reason,
})

export function recordSkip(
  db: Database.Database, account: string, channelId: string, stage: SkipStage, reason: string, nowSec: number,
): void {
  db.prepare(`
    INSERT INTO slack_skips (account, channel_id, stage, failures, first_failed_at, last_failed_at, reason)
    VALUES (?, ?, ?, 1, ?, ?, ?)
    ON CONFLICT (account, channel_id, stage) DO UPDATE SET
      failures = slack_skips.failures + 1, last_failed_at = excluded.last_failed_at, reason = excluded.reason
  `).run(account, channelId, stage, nowSec, nowSec, reason)
}

export function clearSkip(db: Database.Database, account: string, channelId: string, stage: SkipStage): void {
  db.prepare('DELETE FROM slack_skips WHERE account = ? AND channel_id = ? AND stage = ?').run(account, channelId, stage)
}

/** For a conversation the settings no longer read. */
export function forgetSkips(db: Database.Database, account: string, channelId: string): void {
  db.prepare('DELETE FROM slack_skips WHERE account = ? AND channel_id = ?').run(account, channelId)
}
