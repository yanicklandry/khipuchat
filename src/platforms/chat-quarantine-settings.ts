/**
 * Quarantine thresholds of the failing-chat-quarantine spec. No database import, so the
 * CLI router and the doctor can read them without loading the native SQLite module.
 * Also the record shape, shared with the read-only archive reader.
 */
export const DEFAULT_QUARANTINE_AFTER_RUNS = 5
export const DEFAULT_QUARANTINE_AFTER_HOURS = 24
export const DEFAULT_QUARANTINE_RETRY_HOURS = 24

export interface QuarantineSettings {
  /** Consecutive failed runs before quarantine; 0 disables quarantine. */
  readonly afterRuns: number
  /** Hours between the first failure of the streak and the quarantining failure. */
  readonly afterHours: number
  /** Hours between automatic retries of a quarantined chat. */
  readonly retryHours: number
}

function readNumber(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

/** KHIPU_QUARANTINE_AFTER_RUNS, _AFTER_HOURS, _RETRY_HOURS; a missing or invalid value uses the default. */
export function quarantineSettings(env: NodeJS.ProcessEnv = process.env): QuarantineSettings {
  return {
    afterRuns: Math.floor(readNumber(env, 'KHIPU_QUARANTINE_AFTER_RUNS', DEFAULT_QUARANTINE_AFTER_RUNS)),
    afterHours: readNumber(env, 'KHIPU_QUARANTINE_AFTER_HOURS', DEFAULT_QUARANTINE_AFTER_HOURS),
    retryHours: readNumber(env, 'KHIPU_QUARANTINE_RETRY_HOURS', DEFAULT_QUARANTINE_RETRY_HOURS),
  }
}

/** The rule in words, for logs and the doctor. */
export function describeQuarantineRule(settings: QuarantineSettings): string {
  if (settings.afterRuns === 0) return 'quarantine is off (KHIPU_QUARANTINE_AFTER_RUNS=0)'
  return `a chat is quarantined after ${settings.afterRuns} failed runs in a row spanning at least ${settings.afterHours} h`
}

/**
 * The `khipu sync` command for one account: the legacy `default` account has no @name.
 * `khipu sync telegram` alone stays running as a listener, so it gets `--backfill-only`,
 * which only means "exit after the sync" (the run is still incremental).
 */
export function syncCommand(platform: string, account: string): string {
  if (account !== 'default') return `node bin/khipu sync ${platform}@${account}`
  return platform === 'telegram' ? 'node bin/khipu sync telegram --backfill-only' : `node bin/khipu sync ${platform}`
}

export interface ChatFailureRecord {
  readonly platform: string
  readonly account: string
  readonly chatExternalId: string
  readonly chatLabel: string
  /** 0 = recovered: kept until one more successful fetch. */
  readonly consecutiveFailures: number
  readonly firstFailedAt: number | null
  readonly lastAttemptAt: number
  readonly lastError: string | null
  /** The chat's own sync position: it is read from min(account sync time, sinceAt). */
  readonly sinceAt: number
  readonly quarantinedAt: number | null
}

export interface ChatFailureRow {
  platform: string
  account: string
  chat_external_id: string
  chat_label: string
  consecutive_failures: number
  first_failed_at: number | null
  last_attempt_at: number
  last_error: string | null
  since_at: number
  quarantined_at: number | null
}

export const SELECT_FAILURES_SQL =
  'SELECT platform, account, chat_external_id, chat_label, consecutive_failures, first_failed_at, ' +
  'last_attempt_at, last_error, since_at, quarantined_at FROM chat_sync_failures ' +
  'WHERE platform = ? AND account = ? ORDER BY chat_label, chat_external_id'

export function toRecord(row: ChatFailureRow): ChatFailureRecord {
  return {
    platform: row.platform,
    account: row.account,
    chatExternalId: row.chat_external_id,
    chatLabel: row.chat_label,
    consecutiveFailures: row.consecutive_failures,
    firstFailedAt: row.first_failed_at,
    lastAttemptAt: row.last_attempt_at,
    lastError: row.last_error,
    sinceAt: row.since_at,
    quarantinedAt: row.quarantined_at,
  }
}
