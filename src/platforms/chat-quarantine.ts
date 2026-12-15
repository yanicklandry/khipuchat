/**
 * Quarantine of chats that fail every incremental sync (failing-chat-quarantine spec).
 *
 * The no-gap rule (design.md): a chat that fails rejects the run, so the account sync
 * time stays put (PR #23). After N consecutive failed runs spanning at least H hours
 * the chat is quarantined: later runs skip it and resolve, so the account sync time
 * moves again. Every chat with a row in chat_sync_failures is read from the earlier of
 * the account sync time and its own position (`since_at`), which never moves forward
 * while the chat fails or is quarantined, so a recovered chat gets the window it missed.
 * A success ends the streak, so a chat that fails only now and then is never quarantined.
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

/** Deletes the account's quarantined chats (their missed windows are given up); returns how many. */
export function forgetQuarantined(platform: string, account: string, db: Database.Database = getDb()): number {
  return db.prepare(
    'DELETE FROM chat_sync_failures WHERE platform = ? AND account = ? AND quarantined_at IS NOT NULL',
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
  failed(chatExternalId: string, label: string, error: unknown): void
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
      WHEN @afterRuns > 0
        AND chat_sync_failures.consecutive_failures + 1 >= @afterRuns
        AND @now - (CASE
          WHEN chat_sync_failures.consecutive_failures = 0 OR chat_sync_failures.first_failed_at IS NULL THEN @now
          ELSE chat_sync_failures.first_failed_at
        END) >= @afterSeconds
      THEN @now
    END,
    first_failed_at = CASE
      WHEN chat_sync_failures.consecutive_failures = 0 OR chat_sync_failures.first_failed_at IS NULL THEN @now
      ELSE chat_sync_failures.first_failed_at
    END,
    consecutive_failures = chat_sync_failures.consecutive_failures + 1,
    last_attempt_at = @now,
    last_error = @error,
    since_at = MIN(chat_sync_failures.since_at, @since),
    updated_at = @now
  RETURNING quarantined_at
`

/**
 * Starts tracking one incremental run of one account. Reads the account's records
 * once (the snapshot): decisions use the snapshot, writes are single statements, so a
 * daemon cycle and a one-shot sync of the same account never lose an update.
 */
export function beginChatRun(platform: string, account: string, since: Date, deps: ChatRunDeps = {}): ChatRun {
  const db = deps.db ?? getDb()
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000))
  const settings = deps.settings ?? quarantineSettings()
  const options = deps.options ?? currentOptions()
  const log = deps.log ?? ((line: string) => console.log(line))
  const sinceS = Math.floor(since.getTime() / 1000)
  const snapshot = new Map(listChatFailures(platform, account, db).map((r) => [r.chatExternalId, r]))
  const counted: string[] = []
  const quarantinedNow: string[] = []

  const upsert = db.prepare(UPSERT_FAILURE_SQL)
  const recover = db.prepare(`
    UPDATE chat_sync_failures
       SET consecutive_failures = 0, first_failed_at = NULL, quarantined_at = NULL,
           since_at = @fetchStartedAt, last_attempt_at = @now, updated_at = @now
     WHERE platform = @platform AND account = @account AND chat_external_id = @chat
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
      if (record.quarantinedAt === null) return { skip: false, since: chatSince, retry: false }
      const due = now() - record.lastAttemptAt >= settings.retryHours * HOUR_S
      if (options.retryQuarantined || due) return { skip: false, since: chatSince, retry: true }
      log(`[${platform}] skipped quarantined chat ${record.chatLabel} (failing since ${new Date((record.firstFailedAt ?? record.quarantinedAt) * 1000).toISOString()}); retry: ${retryCommand}`)
      return { skip: true, since: chatSince, retry: false }
    },
    succeeded(chat, fetchStartedAt) {
      const record = snapshot.get(chat)
      if (record === undefined) return
      if (record.consecutiveFailures > 0 || record.quarantinedAt !== null) {
        // Kept one more success: a run that skipped this chat concurrently may have moved
        // the account sync time past this fetch, so the next run reads it from here.
        recover.run({ platform, account, chat, fetchStartedAt, now: now() })
        if (record.quarantinedAt !== null) log(`[${platform}] quarantined chat ${record.chatLabel} recovered`)
      } else {
        remove.run(platform, account, chat)
      }
    },
    failed(chat, label, error) {
      const row = upsert.get({
        platform,
        account,
        chat,
        label,
        now: now(),
        error: firstLine(error),
        since: sinceS,
        afterRuns: settings.afterRuns,
        afterSeconds: settings.afterHours * HOUR_S,
      }) as { quarantined_at: number | null }
      if (row.quarantined_at === null) {
        counted.push(`${label} (${chat})`)
        return
      }
      quarantinedNow.push(label)
      const wasQuarantined = snapshot.get(chat)?.quarantinedAt != null
      log(wasQuarantined
        ? `[${platform}] quarantined chat ${label} still fails; it stays quarantined, its missed window is kept`
        : `[${platform}] chat ${label} quarantined: ${describeQuarantineRule(settings)}; later runs skip it and retry it every ${settings.retryHours} h, or now with: ${retryCommand}`)
    },
    finish() {
      failIfChatsFailed(platform, counted)
    },
  }
}
