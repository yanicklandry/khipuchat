import Database from 'better-sqlite3-multiple-ciphers'
import fs from 'fs'
import type { Platform } from './platforms/types'
import { SELECT_FAILURES_SQL, toRecord, type ChatFailureRecord, type ChatFailureRow } from './platforms/chat-quarantine-settings'
import { SELECT_SKIPS_SQL, toSkip, type SlackSkip, type SlackSkipRow } from './platforms/slack/skips'

export interface ArchiveFreshnessReader {
  /** sync_state.last_synced_at for exactly (platform, account), in Unix seconds, or null. */
  recordedSyncAt(platform: Platform, account: string): number | null
  /** MAX(messages.timestamp) over chats with exactly (platform, account), in Unix seconds, or null. */
  newestMessageAt(platform: Platform, account: string): number | null
  /** account_health status and reason, or null without a record (or on an archive older than that table). */
  accountHealth?(platform: Platform, account: string): HealthLabel | null
  /** chat_sync_failures rows of the account; empty on an archive older than that table. */
  chatFailures?(platform: Platform, account: string): ChatFailureRecord[]
  /** slack_skips rows of the account; empty on an archive older than that table. */
  slackSkips?(account: string): SlackSkip[]
  close(): void
}

export interface HealthLabel {
  readonly status: string
  readonly reason: string | null
}

const HEALTH_SQL = 'SELECT status, reason FROM account_health WHERE platform = ? AND account = ?'

export type ArchiveReadFailure =
  | 'unreadable_file'        // stat error other than ENOENT, or SQLITE_CANTOPEN / SQLITE_PERM
  | 'readonly_directory'     // SQLITE_READONLY_DIRECTORY: WAL archive, directory not writable, no -shm
  | 'not_database_or_key'    // SQLITE_NOTADB: not a database, or DB_KEY missing or wrong
  | 'schema_outdated'        // SQLITE_ERROR from a missing table or column at prepare time
  | 'query_failed'           // any other error

/** Fixed texts: never DB_KEY, file content or driver text. */
const FAILURE_MESSAGES: Record<ArchiveReadFailure, string> = {
  unreadable_file: 'file cannot be opened',
  readonly_directory: 'its directory is not writable and no shared-memory file exists',
  not_database_or_key: 'not a database, or DB_KEY is missing or wrong',
  schema_outdated: 'schema is missing or outdated, run a sync first',
  query_failed: 'query failed',
}

export class ArchiveReadError extends Error {
  readonly reason: ArchiveReadFailure

  constructor(reason: ArchiveReadFailure) {
    super(FAILURE_MESSAGES[reason])
    this.name = 'ArchiveReadError'
    this.reason = reason
  }
}

const RECORDED_SQL = 'SELECT last_synced_at FROM sync_state WHERE platform = ? AND account = ?'
const NEWEST_SQL =
  'SELECT MAX(m.timestamp) FROM chats c JOIN messages m ON m.chat_id = c.id WHERE c.platform = ? AND c.account = ?'

function errorCode(err: unknown): string {
  return typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : ''
}

function openFailure(err: unknown): ArchiveReadFailure {
  const code = errorCode(err)
  if (code === 'SQLITE_READONLY_DIRECTORY') return 'readonly_directory'
  if (code === 'SQLITE_NOTADB') return 'not_database_or_key'
  if (code === 'SQLITE_PERM' || code.startsWith('SQLITE_CANTOPEN')) return 'unreadable_file'
  if (code === 'SQLITE_ERROR' && /no such (table|column)/.test(String(err))) return 'schema_outdated'
  return 'query_failed'
}

/** Only a nonexistent path counts as missing; any other stat error is an unreadable archive. */
function archiveExists(dbPath: string): boolean {
  try {
    fs.statSync(dbPath)
    return true
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return false
    throw new ArchiveReadError('unreadable_file')
  }
}

function lookup(statement: Database.Statement, platform: Platform, account: string): number | null {
  try {
    const value = statement.get(platform, account)
    return typeof value === 'number' ? value : null
  } catch {
    throw new ArchiveReadError('query_failed')
  }
}

/** Missing archive: returns a reader whose lookups all return null and that creates nothing. */
export function openArchiveReadOnly(dbPath: string, dbKey: string | undefined): ArchiveFreshnessReader {
  if (!archiveExists(dbPath)) {
    return { recordedSyncAt: () => null, newestMessageAt: () => null, chatFailures: () => [], slackSkips: () => [], close: () => {} }
  }
  let database: Database.Database | undefined
  try {
    const connection = new Database(dbPath, { readonly: true, fileMustExist: true })
    database = connection
    // Same key rule as initDb in db.ts.
    if (dbKey) connection.pragma(`key="${dbKey.replace(/"/g, '')}"`)
    // Preparing reads the schema, so key, format and schema failures surface here.
    const recorded = connection.prepare(RECORDED_SQL).pluck()
    const newest = connection.prepare(NEWEST_SQL).pluck()
    let health: Database.Statement | null = null
    try {
      health = connection.prepare(HEALTH_SQL)
    } catch {
      // Archive written before account_health existed: no health to show.
    }
    let failures: Database.Statement | null = null
    try {
      failures = connection.prepare(SELECT_FAILURES_SQL)
    } catch {
      // Archive written before chat_sync_failures existed: no failing chat to show.
    }
    let skips: Database.Statement | null = null
    try {
      skips = connection.prepare(SELECT_SKIPS_SQL)
    } catch {
      // Archive written before slack_skips existed: no skipped conversation to show.
    }
    return {
      recordedSyncAt: (platform, account) => lookup(recorded, platform, account),
      newestMessageAt: (platform, account) => lookup(newest, platform, account),
      accountHealth: (platform, account) => {
        if (health === null) return null
        try {
          const row = health.get(platform, account) as HealthLabel | undefined
          return row ?? null
        } catch {
          throw new ArchiveReadError('query_failed')
        }
      },
      chatFailures: (platform, account) => {
        if (failures === null) return []
        try {
          return (failures.all(platform, account) as ChatFailureRow[]).map(toRecord)
        } catch {
          throw new ArchiveReadError('query_failed')
        }
      },
      slackSkips: (account) => {
        if (skips === null) return []
        try {
          return (skips.all(account) as SlackSkipRow[]).map(toSkip)
        } catch {
          throw new ArchiveReadError('query_failed')
        }
      },
      close: () => { connection.close() },
    }
  } catch (err) {
    database?.close()
    throw new ArchiveReadError(openFailure(err))
  }
}

/** Every platform name present in the archive's chats (built-in or plugin, loaded or not). */
export function listArchivePlatforms(db: Database.Database): string[] {
  return (db.prepare('SELECT DISTINCT platform FROM chats ORDER BY platform').all() as { platform: string }[]).map(
    (row) => row.platform,
  )
}
