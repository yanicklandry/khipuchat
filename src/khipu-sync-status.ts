import * as path from 'path'
import { initDb, getPlatformLastSyncedAt } from './db'
import type { Platform } from './db'
import type { ArchiveFreshnessReader } from './db-readonly'
import { loadRegistry } from './account-registry'
import type { AccountRegistry, RegistryError } from './account-registry'
import { PLATFORMS } from './sync-all'

initDb(path.join(__dirname, '..', 'khipuchat.db'))

function formatTimestamp(ts: number | null): string {
  if (ts === null) return 'never'
  return new Date(ts * 1000).toLocaleString()
}

export function printSyncStatus(
  registry: AccountRegistry,
  getLastSynced: (platform: Platform, account: string) => number | null,
): void {
  for (const platform of PLATFORMS) {
    const accounts = registry.listAccounts(platform as Platform)
    if (accounts.length === 0) continue

    console.log(`\n${platform}:`)
    for (const account of accounts) {
      const ts = getLastSynced(platform as Platform, account)
      console.log(`  ${account}: ${formatTimestamp(ts)}`)
    }
  }
}

export type Freshness =
  | { kind: 'recorded'; at: number } // Unix seconds
  | { kind: 'newest_message'; at: number } // Unix seconds
  | { kind: 'never' }

export const NEWEST_MESSAGE_LABEL = '(newest message, no sync recorded)'

/** recorded wins; else newest message; else never. */
export function resolveFreshness(
  reader: ArchiveFreshnessReader,
  platform: Platform,
  account: string,
): Freshness {
  const recorded = reader.recordedSyncAt(platform, account)
  if (recorded !== null) return { kind: 'recorded', at: recorded }
  const newest = reader.newestMessageAt(platform, account)
  if (newest !== null) return { kind: 'newest_message', at: newest }
  return { kind: 'never' }
}

/** "never" | "<local time>" | "<local time> (newest message, no sync recorded)" */
export function formatFreshness(freshness: Freshness): string {
  if (freshness.kind === 'never') return 'never'
  const time = formatTimestamp(freshness.at)
  return freshness.kind === 'recorded' ? time : `${time} ${NEWEST_MESSAGE_LABEL}`
}

/** Pure: lines in output order, '' before each platform heading, no trailing newline. */
export function renderSyncStatus(
  registry: AccountRegistry,
  getFreshness: (platform: Platform, account: string) => Freshness,
): string[] {
  const lines: string[] = []
  for (const platform of PLATFORMS) {
    const accounts = registry.listAccounts(platform)
    if (accounts.length === 0) continue

    lines.push('', `${platform}:`)
    for (const account of accounts) {
      lines.push(`  ${account}: ${formatFreshness(getFreshness(platform, account))}`)
    }
  }
  return lines
}

const REGISTRY_ERROR_KINDS: readonly string[] = [
  'missing_env',
  'duplicate_name',
  'empty_name',
] satisfies RegistryError['kind'][]

function isRegistryError(err: unknown): err is Error & RegistryError {
  return err instanceof Error && 'kind' in err && REGISTRY_ERROR_KINDS.includes(String(err.kind))
}

/**
 * Value-free description of a registry load failure. A `missing_env` "variable" is the
 * config value minus its leading `$`, so it may be a literal secret: name it only when it
 * matches /^[A-Z_][A-Z0-9_]*$/.
 */
export function describeConfigError(err: unknown): string {
  if (isRegistryError(err)) {
    if (err.kind !== 'missing_env' || /^[A-Z_][A-Z0-9_]*$/.test(err.variable)) return err.message
    return `a "$" value for account "${err.account}" on platform "${err.platform}" does not name a set variable`
  }
  if (err instanceof SyntaxError) return 'khipu.config.json is not valid JSON'
  // Only file system errors carry a syscall; their code is a fixed identifier such as EACCES.
  if (err instanceof Error && 'syscall' in err && 'code' in err) {
    return `cannot read khipu.config.json (${String(err.code)})`
  }
  return 'invalid account configuration in khipu.config.json'
}

if (require.main === module) {
  const registry = loadRegistry()
  printSyncStatus(registry, getPlatformLastSyncedAt)
  process.exit(0)
}
