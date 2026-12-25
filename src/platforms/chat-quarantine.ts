/**
 * Tracking of chats that fail in a sync, and quarantine of those that fail every time
 * (failing-chat-quarantine spec).
 *
 * The no-gap rule (design.md): a chat that fails rejects the run, so the account sync
 * time stays put (PR #23). After N consecutive failed runs spanning at least H hours
 * the chat is quarantined: later runs skip it and resolve, so the account sync time
 * moves again. Every chat with a row in chat_sync_failures is read from the earlier of
 * the account sync time and its own position (`since_at`), which never moves forward
 * while the chat fails or is quarantined, so a recovered chat gets the window it missed.
 * A success ends the streak, so a chat that fails only now and then is never quarantined.
 *
 * A full sync (first sync, --force) records its failed chats here too, but resolves: the
 * record alone keeps the window, because the next run reads the chat from its position.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type Database from 'better-sqlite3-multiple-ciphers'
import { getDb } from '../db'
import { failIfChatsFailed } from './chat-sync-failures'
import { describeQuarantineRule, quarantineSettings, syncCommand, toRecord, SELECT_FAILURES_SQL, type ChatFailureRecord, type ChatFailureRow, type QuarantineSettings } from './chat-quarantine-settings'

export * from './chat-quarantine-settings'

const HOUR_S = 3600
const ERROR_MAX = 200

// ── Run options (set by runPlatformSync from the command line) ───────────────

export interface ChatRunOptions {
  /** Retry every quarantined chat now, whatever the back-off (`--retry-quarantined`). */
  readonly retryQuarantined: boolean
}

const optionStorage = new AsyncLocalStorage<ChatRunOptions>()

/** Runs `fn` with these options; adapters called outside (the daemon) get the defaults. */
export function withChatRunOptions<T>(options: ChatRunOptions, fn: () => Promise<T>): Promise<T> {
  return optionStorage.run(options, fn)
}

function currentOptions(): ChatRunOptions {
  return optionStorage.getStore() ?? { retryQuarantined: false }
}

// ── Records ──────────────────────────────────────────────────────────────────

/** Every record of one account, recovered ones included. */
export function listChatFailures(platform: string, account: string, db: Database.Database = getDb()): ChatFailureRecord[] {
  return (db.prepare(SELECT_FAILURES_SQL).all(platform, account) as ChatFailureRow[]).map(toRecord)
}

/**
 * Deletes the account's quarantined and failing chat records (their missed windows are
 * given up); recovered records stay. Returns how many.
 */
export function forgetQuarantined(platform: string, account: string, db: Database.Database = getDb()): number {
  return db.prepare(
    'DELETE FROM chat_sync_failures WHERE platform = ? AND account = ? AND (quarantined_at IS NOT NULL OR consecutive_failures > 0)',
  ).run(platform, account).changes
}

function firstLine(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  const line = text.split('\n', 1)[0] ?? ''
  return line.length > ERROR_MAX ? `${line.slice(0, ERROR_MAX - 1)}…` : line
}

// ── One run ──────────────────────────────────────────────────────────────────

export interface ChatPlan {
  /** True: do not fetch this chat in this run (quarantined, not due for a retry). */
  readonly skip: boolean
  /** Fetch messages after this time: the earlier of the account sync time and the chat position. */
  readonly since: Date
  /** True when this fetch retries a quarantined chat. */
  readonly retry: boolean
}

export interface ChatRun {
  plan(chatExternalId: string): ChatPlan
  /** The chat's messages were fetched and stored; `fetchStartedAt` is unix seconds before the fetch. */
  succeeded(chatExternalId: string, fetchStartedAt: number): void
  /**
   * `position`: unix seconds the retry reads the chat from, when earlier than the run's
   * own start point (0 = from the start, for a chat never read).
   */
  failed(chatExternalId: string, label: string, error: unknown, position?: number): void
  /** Throws ChatSyncFailedError naming the failures that still hold the account sync time. */
  finish(): void
  /** Unix seconds, from the run's clock. */
  now(): number
}

export interface ChatRunDeps {
  readonly db?: Database.Database
  /** Unix seconds. */
  readonly now?: () => number
  readonly settings?: QuarantineSettings
  readonly options?: ChatRunOptions
  readonly log?: (line: string) => void
}

/**
 * The failure continues the current streak: the record is failing, and either it is
 * quarantined or its last attempt is recent. After a long pause (the Mac asleep, the
 * daemon stopped) a failure starts a new streak, so a few quick failures after the
 * pause cannot meet the hours threshold measured from a failure days ago.
 */
const CONTINUES = `(
  chat_sync_failures.consecutive_failures > 0
  AND chat_sync_failures.first_failed_at IS NOT NULL
  AND (chat_sync_failures.quarantined_at IS NOT NULL OR @gapSeconds <= 0 OR @now - chat_sync_failures.last_attempt_at <= @gapSeconds)
)`
const NEW_COUNT = `(CASE WHEN ${CONTINUES} THEN chat_sync_failures.consecutive_failures + 1 ELSE 1 END)`
const NEW_FIRST = `(CASE WHEN ${CONTINUES} THEN chat_sync_failures.first_failed_at ELSE @now END)`

/** One statement: every SET expression reads the old row, so concurrent runs lose no update. */
const UPSERT_FAILURE_SQL = `
  INSERT INTO chat_sync_failures (
    platform, account, chat_external_id, chat_label, consecutive_failures, first_failed_at,
    last_attempt_at, last_error, since_at, quarantined_at, updated_at
  ) VALUES (
    @platform, @account, @chat, @label, 1, @now, @now, @error, @since,
    CASE WHEN @afterRuns > 0 AND @afterRuns <= 1 AND @afterSeconds <= 0 THEN @now END,
    @now
  )
  ON CONFLICT (platform, account, chat_external_id) DO UPDATE SET
    chat_label = excluded.chat_label,
    quarantined_at = CASE
      WHEN chat_sync_failures.quarantined_at IS NOT NULL THEN chat_sync_failures.quarantined_at
      WHEN @afterRuns > 0 AND ${NEW_COUNT} >= @afterRuns AND @now - ${NEW_FIRST} >= @afterSeconds THEN @now
    END,
    first_failed_at = ${NEW_FIRST},
    consecutive_failures = ${NEW_COUNT},
    last_attempt_at = @now,
    last_error = @error,
    since_at = MIN(chat_sync_failures.since_at, @since),
    updated_at = @now
  RETURNING quarantined_at
`

const MAX_LOGGED_CHATS = 5

function listLabels(labels: readonly string[]): string {
  const more = labels.length > MAX_LOGGED_CHATS ? ` and ${labels.length - MAX_LOGGED_CHATS} more` : ''
  return labels.slice(0, MAX_LOGGED_CHATS).join(', ') + more
}

/** A full sync: it fetches every chat it lists, so there is no plan. */
export interface BackfillRun extends Omit<ChatRun, 'plan'> {
  /** The account has no sync time yet: if this run rejects, the next one is a full sync again. */
  readonly firstSync: boolean
}

/**
 * Starts tracking one full sync of one account. A failed chat is recorded with the
 * previous sync time as its position (0 on a first sync), so the sync time may move and
 * the next incremental run still reads what the chat missed. The run rejects only when
 * the sync time must not move: every attempted chat failed (two or more; no position is
 * recorded then), or a record could not be written.
 */
export function beginBackfillRun(platform: string, account: string, deps: ChatRunDeps = {}): BackfillRun {
  const row = (deps.db ?? getDb()).prepare('SELECT last_synced_at FROM sync_state WHERE platform = ? AND account = ?')
    .get(platform, account) as { last_synced_at: number } | undefined
  const { now, succeeded, failed, finish } = startRun(platform, account, row?.last_synced_at ?? 0, deps, true)
  return { firstSync: row === undefined, now, succeeded, failed, finish }
}

/**
 * Starts tracking one incremental run of one account. Reads the account's records
 * once (the snapshot): decisions use the snapshot, writes are single statements, so a
 * daemon cycle and a one-shot sync of the same account never lose an update.
 *
 * Failures are written when the run finishes. A run in which every attempted chat
 * failed (two or more) is an account problem (network, bridge, flood wait), not a
 * chat problem: it rejects as usual but counts toward no quarantine.
 */
export function beginChatRun(platform: string, account: string, since: Date, deps: ChatRunDeps = {}): ChatRun {
  return startRun(platform, account, Math.floor(since.getTime() / 1000), deps, false)
}

function startRun(platform: string, account: string, sinceS: number, deps: ChatRunDeps, fullSync: boolean): ChatRun {
  const since = new Date(sinceS * 1000)
  const db = deps.db ?? getDb()
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000))
  const settings = deps.settings ?? quarantineSettings()
  const options = deps.options ?? currentOptions()
  const log = deps.log ?? ((line: string) => console.log(line))
  const enabled = settings.afterRuns > 0
  const snapshot = new Map(listChatFailures(platform, account, db).map((r) => [r.chatExternalId, r]))
  const failures: Array<{ chat: string; label: string; error: string; at: number; position: number }> = []
  const skipped: string[] = []
  let successes = 0

  const upsert = db.prepare(UPSERT_FAILURE_SQL)
  const recover = db.prepare(`
    UPDATE chat_sync_failures
       SET consecutive_failures = 0, first_failed_at = NULL, quarantined_at = NULL,
           since_at = @fetchStartedAt, last_attempt_at = @now, updated_at = @now
     WHERE platform = @platform AND account = @account AND chat_external_id = @chat
  `)
  // A record another run wrote after this run's snapshot: end its streak, keep its position.
  const recoverUnseen = db.prepare(`
    UPDATE chat_sync_failures
       SET consecutive_failures = 0, first_failed_at = NULL,
           since_at = MIN(since_at, @fetchStartedAt), last_attempt_at = @now, updated_at = @now
     WHERE platform = @platform AND account = @account AND chat_external_id = @chat
       AND consecutive_failures > 0 AND quarantined_at IS NULL
  `)
  const remove = db.prepare(`
    DELETE FROM chat_sync_failures
     WHERE platform = ? AND account = ? AND chat_external_id = ? AND consecutive_failures = 0
  `)

  const retryCommand = `${syncCommand(platform, account)} --retry-quarantined`

  return {
    now,
    plan(chat) {
      const record = snapshot.get(chat)
      if (record === undefined) return { skip: false, since, retry: false }
      const chatSince = new Date(Math.min(sinceS, record.sinceAt) * 1000)
      // Quarantine off (KHIPU_QUARANTINE_AFTER_RUNS=0): a quarantined chat is fetched like any other.
      if (record.quarantinedAt === null || !enabled) return { skip: false, since: chatSince, retry: false }
      const due = now() - record.lastAttemptAt >= settings.retryHours * HOUR_S
      if (options.retryQuarantined || due) return { skip: false, since: chatSince, retry: true }
      skipped.push(record.chatLabel)
      return { skip: true, since: chatSince, retry: false }
    },
    succeeded(chat, fetchStartedAt) {
      successes++
      const record = snapshot.get(chat)
      // The messages are stored: a failed bookkeeping write only logs, and loses nothing
      // (the record keeps its position and the next success retries the write).
      try {
        if (record === undefined) {
          recoverUnseen.run({ platform, account, chat, fetchStartedAt, now: now() })
        } else if (record.consecutiveFailures > 0 || record.quarantinedAt !== null) {
          // Kept one more success: a run that skipped this chat concurrently may have moved
          // the account sync time past this fetch, so the next run reads it from here.
          recover.run({ platform, account, chat, fetchStartedAt, now: now() })
          if (record.quarantinedAt !== null) log(`[${platform}] quarantined chat ${record.chatLabel} recovered`)
        } else {
          remove.run(platform, account, chat)
        }
      } catch (err) {
        log(`[${platform}] could not record the success of chat ${chat}: ${firstLine(err)}`)
      }
    },
    failed(chat, label, error, position = sinceS) {
      failures.push({ chat, label, error: firstLine(error), at: now(), position: Math.min(position, sinceS) })
    },
    finish() {
      if (skipped.length > 0) {
        log(`[${platform}] skipped ${skipped.length} quarantined chat(s): ${listLabels(skipped)}; retry: ${retryCommand}`)
      }
      const accountWide = failures.length >= 2 && successes === 0
      if (accountWide) {
        log(`[${platform}] all ${failures.length} attempted chats failed: an account problem, not counted toward quarantine`)
      }
      const counted: string[] = []
      const quarantinedNow: string[] = []
      const stillQuarantined: string[] = []
      const retriedNext: string[] = []
      for (const failure of failures) {
        const wasQuarantined = snapshot.get(failure.chat)?.quarantinedAt != null
        const name = `${failure.label} (${failure.chat})`
        // Account problem: only a quarantined chat's retry is recorded (it stays quarantined).
        if (accountWide && !wasQuarantined) {
          counted.push(name)
          continue
        }
        let quarantinedAt: number | null = null
        let recorded = false
        try {
          const row = upsert.get({
            platform,
            account,
            chat: failure.chat,
            label: failure.label,
            now: failure.at,
            error: failure.error,
            since: failure.position,
            afterRuns: accountWide ? 0 : settings.afterRuns,
            afterSeconds: settings.afterHours * HOUR_S,
            gapSeconds: (settings.afterHours * HOUR_S) / 2,
          }) as { quarantined_at: number | null }
          quarantinedAt = row.quarantined_at
          recorded = true
        } catch (err) {
          log(`[${platform}] could not record the failure of chat ${name}: ${firstLine(err)}`)
        }
        if (quarantinedAt === null || !enabled) (fullSync && recorded ? retriedNext : counted).push(name)
        else if (wasQuarantined) stillQuarantined.push(failure.label)
        else quarantinedNow.push(failure.label)
      }
      if (stillQuarantined.length > 0) {
        log(`[${platform}] ${stillQuarantined.length} quarantined chat(s) still fail and stay quarantined, their missed windows kept: ${listLabels(stillQuarantined)}`)
      }
      if (retriedNext.length > 0) {
        log(`[${platform}] ${retriedNext.length} chat(s) failed in this full sync; the next sync reads what they missed: ${listLabels(retriedNext)}`)
      }
      if (quarantinedNow.length > 0) {
        log(`[${platform}] quarantined ${listLabels(quarantinedNow)}: ${describeQuarantineRule(settings)}; later runs skip it and retry it every ${settings.retryHours} h, or now with: ${retryCommand}`)
      }
      failIfChatsFailed(platform, counted)
    },
  }
}
