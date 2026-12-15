import type Database from 'better-sqlite3-multiple-ciphers'
import type { AccountCredentials } from '../account-registry'

/** The platforms built into khipuchat, in the order every sync path runs them. */
export const BUILTIN_PLATFORMS = [
  'telegram',
  'imessage',
  'discord',
  'slack',
  'email',
  'whatsapp',
  'signal',
  'facebook',
  'zalo',
] as const

export type BuiltinPlatform = (typeof BUILTIN_PLATFORMS)[number]

/** A platform name registered by a loaded plugin (see src/plugins/). */
export type PluginPlatform = string & { readonly __pluginPlatform: true }

/** A built-in platform or a loaded plugin platform. */
export type Platform = BuiltinPlatform | PluginPlatform

const BUILTIN_SET: ReadonlySet<string> = new Set(BUILTIN_PLATFORMS)

export function isBuiltinPlatform(name: string): name is BuiltinPlatform {
  return BUILTIN_SET.has(name)
}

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
