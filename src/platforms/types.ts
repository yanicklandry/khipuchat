import type Database from 'better-sqlite3-multiple-ciphers'
import type { AccountCredentials } from '../account-registry'

export type Platform = 'telegram' | 'imessage' | 'discord' | 'slack' | 'whatsapp' | 'email' | 'signal' | 'facebook' | 'zalo'

/** What a platform needs from the host in order to run. */
export type PlatformRequirement = 'macos' | 'local-session' | 'network'

export interface PlatformAdapter {
  readonly platform: Platform
  readonly account: string
  runBackfill(db: Database.Database): Promise<void>
  startListener(db: Database.Database): void
  /** Optional. If present, called instead of runBackfill when since is available and --backfill is not set. */
  syncIncremental?(db: Database.Database, since: Date): Promise<void>
  /** Optional default daemon interval (positive ms); WATCH_INTERVAL_<PLATFORM>_MS still wins. */
  readonly pollIntervalMs?: number
}

export type AdapterFactory = (account: string, credentials: AccountCredentials) => PlatformAdapter
