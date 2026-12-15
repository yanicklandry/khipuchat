/**
 * Reads and writes the Slack-internal tables (slack_accounts, slack_channel_state,
 * slack_threads). No DDL: the tables exist after initDb through the schema registry.
 */
import type Database from 'better-sqlite3-multiple-ciphers'
import type { SlackBackend, SlackIdentity } from './types'
import { compareTs, maxTs } from './ts'

export interface ChannelState {
  readonly account: string
  readonly channelId: string
  readonly chatId: number
  /** newest stored ts; null => not initialized */
  readonly cursorTs: string | null
  readonly lastActivityTs: string | null
  /** epoch ms */
  readonly lastPolledAt: number | null
  /** oldest ts reached by history import */
  readonly backfillBeforeTs: string | null
  readonly backfillDone: boolean
  readonly member: boolean
  /** a newer-than-cursor read that stopped early stored every message in [pendingLowTs, pendingHighTs] */
  readonly pendingLowTs: string | null
  readonly pendingHighTs: string | null
}

export interface ThreadState {
  readonly account: string
  readonly channelId: string
  readonly threadTs: string
  /** as reported by Slack */
  readonly latestReplyTs: string | null
  /** newest reply stored */
  readonly fetchedReplyTs: string | null
  /** unix seconds of the latest reply */
  readonly lastActivityAt: number
}

/** Progress of the late-reply scan of one conversation (revision 2026-12-15). */
export interface ThreadScanState {
  readonly account: string
  readonly channelId: string
  /** replies with a ts at or before this one predate the first scan: stored as history */
  readonly baselineTs: string
  /** resume position of a pass in progress; null => the next pass starts at the newest message */
  readonly beforeTs: string | null
  /** epoch ms of the last completed pass */
  readonly scannedAt: number | null
}

export interface AccountIdentityRow extends SlackIdentity {
  readonly account: string
  readonly backend: SlackBackend
  readonly fingerprint: string
  /** epoch ms of the last successful auth.test */
  readonly verifiedAt: number
}

export interface SlackStateStore {
  getIdentity(account: string): AccountIdentityRow | null
  findAccountByTeam(teamId: string): string | null
  saveIdentity(row: AccountIdentityRow): void
  listChannels(account: string): readonly ChannelState[]
  getChannel(account: string, channelId: string): ChannelState | null
  upsertChannel(account: string, channelId: string, chatId: number, init: Partial<ChannelState>): ChannelState
  setCursor(account: string, channelId: string, cursorTs: string, lastPolledAt: number): void
  markPolled(account: string, channelId: string, lastPolledAt: number): void
  setBackfill(account: string, channelId: string, beforeTs: string | null, done: boolean): void
  setPending(account: string, channelId: string, lowTs: string | null, highTs: string | null): void
  markMembership(account: string, presentIds: readonly string[]): void
  resetHistoryImport(account: string): void
  upsertThread(t: ThreadState): void
  listActiveThreads(account: string, channelId: string, sinceEpochSec: number, limit: number): readonly ThreadState[]
  /** Threads with known replies not fetched yet, any age, most recently active first. */
  listPendingThreads(account: string, channelId: string, limit: number): readonly ThreadState[]
  getThread(account: string, channelId: string, threadTs: string): ThreadState | null
  /** A thread Slack no longer has: marks its known replies fetched and its activity as none, so it is neither retried nor re-checked. */
  settleThread(account: string, channelId: string, threadTs: string): void
  /** Deletes fully fetched threads idle since before sinceEpochSec; returns the count. */
  pruneThreads(account: string, channelId: string, sinceEpochSec: number): number
  getThreadScan(account: string, channelId: string): ThreadScanState | null
  saveThreadScan(s: ThreadScanState): void
}

interface ChannelRow {
  account: string; channel_id: string; chat_id: number; cursor_ts: string | null; last_activity_ts: string | null
  last_polled_at: number | null; backfill_before_ts: string | null; backfill_done: number; member: number
  pending_low_ts: string | null; pending_high_ts: string | null
}
interface ThreadRow {
  account: string; channel_id: string; thread_ts: string; latest_reply_ts: string | null
  fetched_reply_ts: string | null; last_activity_at: number
}
interface ThreadScanRow { account: string; channel_id: string; baseline_ts: string; before_ts: string | null; scanned_at: number | null }
interface IdentityRow {
  account: string; team_id: string; team_name: string; team_url: string; user_id: string; user_name: string
  enterprise_id: string | null; backend: string; fingerprint: string; verified_at: number
}

const toChannel = (r: ChannelRow): ChannelState => ({
  account: r.account, channelId: r.channel_id, chatId: r.chat_id, cursorTs: r.cursor_ts,
  lastActivityTs: r.last_activity_ts, lastPolledAt: r.last_polled_at, backfillBeforeTs: r.backfill_before_ts,
  backfillDone: r.backfill_done === 1, member: r.member === 1,
  pendingLowTs: r.pending_low_ts, pendingHighTs: r.pending_high_ts,
})
const toThread = (r: ThreadRow): ThreadState => ({
  account: r.account, channelId: r.channel_id, threadTs: r.thread_ts, latestReplyTs: r.latest_reply_ts,
  fetchedReplyTs: r.fetched_reply_ts, lastActivityAt: r.last_activity_at,
})
const toIdentity = (r: IdentityRow): AccountIdentityRow => ({
  account: r.account, teamId: r.team_id, teamName: r.team_name, url: r.team_url, userId: r.user_id,
  userName: r.user_name, enterpriseId: r.enterprise_id, backend: r.backend as SlackBackend,
  fingerprint: r.fingerprint, verifiedAt: r.verified_at,
})

export function createSlackStateStore(db: Database.Database): SlackStateStore {
  const getChannel = (account: string, channelId: string): ChannelState | null => {
    const row = db.prepare('SELECT * FROM slack_channel_state WHERE account = ? AND channel_id = ?')
      .get(account, channelId) as ChannelRow | undefined
    return row === undefined ? null : toChannel(row)
  }
  const getThread = (account: string, channelId: string, threadTs: string): ThreadState | null => {
    const row = db.prepare('SELECT * FROM slack_threads WHERE account = ? AND channel_id = ? AND thread_ts = ?')
      .get(account, channelId, threadTs) as ThreadRow | undefined
    return row === undefined ? null : toThread(row)
  }

  const listChannels = (account: string): readonly ChannelState[] =>
    (db.prepare('SELECT * FROM slack_channel_state WHERE account = ? ORDER BY channel_id')
      .all(account) as ChannelRow[]).map(toChannel)

  return {
    getIdentity(account) {
      const row = db.prepare('SELECT * FROM slack_accounts WHERE account = ?').get(account) as IdentityRow | undefined
      return row === undefined ? null : toIdentity(row)
    },
    findAccountByTeam(teamId) {
      const row = db.prepare('SELECT account FROM slack_accounts WHERE team_id = ? ORDER BY account LIMIT 1')
        .get(teamId) as { account: string } | undefined
      return row?.account ?? null
    },
    saveIdentity(r) {
      db.prepare(`
        INSERT INTO slack_accounts (account, team_id, team_name, team_url, user_id, user_name, enterprise_id, backend, fingerprint, verified_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account) DO UPDATE SET team_id = excluded.team_id, team_name = excluded.team_name,
          team_url = excluded.team_url, user_id = excluded.user_id, user_name = excluded.user_name,
          enterprise_id = excluded.enterprise_id, backend = excluded.backend, fingerprint = excluded.fingerprint,
          verified_at = excluded.verified_at
      `).run(r.account, r.teamId, r.teamName, r.url, r.userId, r.userName, r.enterpriseId, r.backend, r.fingerprint, r.verifiedAt)
    },
    listChannels,
    getChannel,
    upsertChannel(account, channelId, chatId, init) {
      const existing = getChannel(account, channelId)
      if (existing === null) {
        db.prepare(`
          INSERT INTO slack_channel_state (account, channel_id, chat_id, cursor_ts, last_activity_ts, last_polled_at, backfill_before_ts, backfill_done, member)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
        `).run(account, channelId, chatId, init.cursorTs ?? null, init.lastActivityTs ?? init.cursorTs ?? null,
          init.lastPolledAt ?? null, init.backfillBeforeTs ?? null, init.backfillDone === true ? 1 : 0)
      } else {
        db.prepare('UPDATE slack_channel_state SET chat_id = ?, member = 1 WHERE account = ? AND channel_id = ?')
          .run(chatId, account, channelId)
      }
      return getChannel(account, channelId)!
    },
    setCursor(account, channelId, cursorTs, lastPolledAt) {
      const current = getChannel(account, channelId)
      if (current === null) return
      const cursor = maxTs(current.cursorTs, cursorTs)
      const activity = maxTs(current.lastActivityTs, cursorTs)
      db.prepare('UPDATE slack_channel_state SET cursor_ts = ?, last_activity_ts = ?, last_polled_at = ? WHERE account = ? AND channel_id = ?')
        .run(cursor, activity, lastPolledAt, account, channelId)
    },
    markPolled(account, channelId, lastPolledAt) {
      db.prepare('UPDATE slack_channel_state SET last_polled_at = ? WHERE account = ? AND channel_id = ?')
        .run(lastPolledAt, account, channelId)
    },
    setBackfill(account, channelId, beforeTs, done) {
      db.prepare('UPDATE slack_channel_state SET backfill_before_ts = ?, backfill_done = ? WHERE account = ? AND channel_id = ?')
        .run(beforeTs, done ? 1 : 0, account, channelId)
    },
    setPending(account, channelId, lowTs, highTs) {
      db.prepare('UPDATE slack_channel_state SET pending_low_ts = ?, pending_high_ts = ? WHERE account = ? AND channel_id = ?')
        .run(lowTs, highTs, account, channelId)
    },
    markMembership(account, presentIds) {
      const present = new Set(presentIds)
      const update = db.prepare('UPDATE slack_channel_state SET member = ? WHERE account = ? AND channel_id = ?')
      db.transaction(() => {
        for (const ch of listChannels(account)) {
          const member = present.has(ch.channelId) ? 1 : 0
          if ((ch.member ? 1 : 0) !== member) update.run(member, account, ch.channelId)
        }
      })()
    },
    resetHistoryImport(account) {
      db.prepare('UPDATE slack_channel_state SET backfill_done = 0, backfill_before_ts = NULL WHERE account = ?').run(account)
    },
    upsertThread(t) {
      const current = getThread(t.account, t.channelId, t.threadTs)
      // Positions never move backwards.
      const latest = maxTs(current?.latestReplyTs ?? null, t.latestReplyTs)
      const fetched = maxTs(current?.fetchedReplyTs ?? null, t.fetchedReplyTs)
      const activity = Math.max(current?.lastActivityAt ?? 0, t.lastActivityAt)
      db.prepare(`
        INSERT INTO slack_threads (account, channel_id, thread_ts, latest_reply_ts, fetched_reply_ts, last_activity_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(account, channel_id, thread_ts) DO UPDATE SET latest_reply_ts = excluded.latest_reply_ts,
          fetched_reply_ts = excluded.fetched_reply_ts, last_activity_at = excluded.last_activity_at
      `).run(t.account, t.channelId, t.threadTs, latest, fetched, activity)
    },
    listActiveThreads(account, channelId, sinceEpochSec, limit) {
      if (limit <= 0) return []
      return (db.prepare(`
        SELECT * FROM slack_threads WHERE account = ? AND channel_id = ? AND last_activity_at >= ?
        ORDER BY last_activity_at DESC, thread_ts DESC LIMIT ?
      `).all(account, channelId, sinceEpochSec, limit) as ThreadRow[]).map(toThread)
    },
    listPendingThreads(account, channelId, limit) {
      if (limit <= 0) return []
      return (db.prepare(`
        SELECT * FROM slack_threads WHERE account = ? AND channel_id = ? AND latest_reply_ts IS NOT NULL
          AND (fetched_reply_ts IS NULL OR fetched_reply_ts <> latest_reply_ts)
        ORDER BY last_activity_at DESC, thread_ts DESC
      `).all(account, channelId) as ThreadRow[]).map(toThread).filter(threadHasNewReplies).slice(0, limit)
    },
    getThread,
    settleThread(account, channelId, threadTs) {
      db.prepare('UPDATE slack_threads SET fetched_reply_ts = latest_reply_ts, last_activity_at = 0 WHERE account = ? AND channel_id = ? AND thread_ts = ?')
        .run(account, channelId, threadTs)
    },
    pruneThreads(account, channelId, sinceEpochSec) {
      const rows = db.prepare('SELECT * FROM slack_threads WHERE account = ? AND channel_id = ? AND last_activity_at < ?')
        .all(account, channelId, sinceEpochSec) as ThreadRow[]
      const del = db.prepare('DELETE FROM slack_threads WHERE account = ? AND channel_id = ? AND thread_ts = ?')
      let deleted = 0
      db.transaction(() => {
        for (const t of rows.map(toThread)) {
          // Threads with replies still to fetch stay until they are fetched (5.6).
          if (threadHasNewReplies(t)) continue
          deleted += del.run(account, channelId, t.threadTs).changes
        }
      })()
      return deleted
    },
    getThreadScan(account, channelId) {
      const row = db.prepare('SELECT * FROM slack_thread_scan WHERE account = ? AND channel_id = ?')
        .get(account, channelId) as ThreadScanRow | undefined
      return row === undefined ? null : {
        account: row.account, channelId: row.channel_id, baselineTs: row.baseline_ts, beforeTs: row.before_ts, scannedAt: row.scanned_at,
      }
    },
    saveThreadScan(t) {
      db.prepare(`
        INSERT INTO slack_thread_scan (account, channel_id, baseline_ts, before_ts, scanned_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(account, channel_id) DO UPDATE SET before_ts = excluded.before_ts, scanned_at = excluded.scanned_at
      `).run(t.account, t.channelId, t.baselineTs, t.beforeTs, t.scannedAt)
    },
  }
}

/** True when a thread has replies newer than the ones stored. */
export function threadHasNewReplies(t: ThreadState): boolean {
  if (t.latestReplyTs === null) return false
  return t.fetchedReplyTs === null || compareTs(t.latestReplyTs, t.fetchedReplyTs) > 0
}
