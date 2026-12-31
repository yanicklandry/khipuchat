import type Database from 'better-sqlite3-multiple-ciphers'
import type { AccountCredentials } from '../account-registry'

/** The built-in platforms that are synced, in the order every sync path runs them. */
export const SYNCED_PLATFORMS = [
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

/** The built-in platforms whose messages only come from a `khipu import` command: no sync path runs them. */
export const IMPORT_ONLY_PLATFORMS = ['linkedin'] as const

/** Every platform built into khipuchat. Sync paths use SYNCED_PLATFORMS instead. */
export const BUILTIN_PLATFORMS = [...SYNCED_PLATFORMS, ...IMPORT_ONLY_PLATFORMS] as const

export type SyncedPlatform = (typeof SYNCED_PLATFORMS)[number]
export type ImportOnlyPlatform = (typeof IMPORT_ONLY_PLATFORMS)[number]
export type BuiltinPlatform = (typeof BUILTIN_PLATFORMS)[number]

/** A platform name registered by a loaded plugin (see src/plugins/). */
export type PluginPlatform = string & { readonly __pluginPlatform: true }

/** A built-in platform or a loaded plugin platform. */
export type Platform = BuiltinPlatform | PluginPlatform

const BUILTIN_SET: ReadonlySet<string> = new Set(BUILTIN_PLATFORMS)

export function isBuiltinPlatform(name: string): name is BuiltinPlatform {
  return BUILTIN_SET.has(name)
}

const IMPORT_ONLY_SET: ReadonlySet<string> = new Set(IMPORT_ONLY_PLATFORMS)

export function isImportOnlyPlatform(name: string): name is ImportOnlyPlatform {
  return IMPORT_ONLY_SET.has(name)
}

/** The configuration object without the keys of import-only platforms, which have no account to configure. */
export function withoutImportOnlyKeys<T>(raw: Readonly<Record<string, T>>): Record<string, T> {
  return Object.fromEntries(Object.entries(raw).filter(([key]) => !isImportOnlyPlatform(key)))
}

/** Shape of a plugin platform name: a lowercase letter, then lowercase letters, digits or hyphens. */
export const PLUGIN_NAME_PATTERN = /^[a-z][a-z0-9-]*$/

/**
 * Names no plugin can take besides the built-in platforms: `all` is the `khipu sync all`
 * keyword; `constructor` would hit Object.prototype in platform-keyed lookups.
 */
export const RESERVED_PLATFORM_NAMES: ReadonlySet<string> = new Set(['all', 'constructor'])

export type PlatformNameCheck =
  | { readonly kind: 'builtin'; readonly name: BuiltinPlatform }
  | { readonly kind: 'plugin'; readonly name: PluginPlatform }
  | { readonly kind: 'reserved' }
  | { readonly kind: 'invalid' }

/**
 * What a platform name in a config file can be, without loading plugin code: a built-in, a
 * name a plugin could register, or neither. A built-in name is always the built-in, so a
 * plugin id can never shadow it (the loader refuses such plugins too).
 */
export function checkPlatformName(name: string): PlatformNameCheck {
  if (isBuiltinPlatform(name)) return { kind: 'builtin', name }
  if (RESERVED_PLATFORM_NAMES.has(name)) return { kind: 'reserved' }
  if (PLUGIN_NAME_PATTERN.test(name)) return { kind: 'plugin', name: name as PluginPlatform }
  return { kind: 'invalid' }
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    prev = row
  }
  return prev[b.length]
}

/** The built-in platform a name is probably a typo of (edit distance 1, or 2 for names over 5 characters), or null. */
export function nearBuiltinPlatform(name: string): BuiltinPlatform | null {
  let best: BuiltinPlatform | null = null
  let bestDistance = name.length > 5 ? 3 : 2
  for (const b of BUILTIN_PLATFORMS) {
    const d = editDistance(name, b)
    if (d > 0 && d < bestDistance) { best = b; bestDistance = d }
  }
  return best
}

/** A " (did you mean 'telegram'?)" hint for a likely typo of a built-in name, else ''. */
export function builtinTypoHint(name: string): string {
  const near = nearBuiltinPlatform(name)
  return near === null ? '' : ` (did you mean '${near}'?)`
}

/** The plugin platform names among `names` (for example the archive's platforms): built-in, reserved and malformed names are dropped. */
export function pluginPlatformsOf(names: Iterable<string>): Set<PluginPlatform> {
  const out = new Set<PluginPlatform>()
  for (const n of names) {
    const c = checkPlatformName(n)
    if (c.kind === 'plugin') out.add(c.name)
  }
  return out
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
