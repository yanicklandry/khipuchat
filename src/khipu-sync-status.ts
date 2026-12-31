import * as fs from 'fs'
import * as path from 'path'
import * as dotenv from 'dotenv'
import type { Platform } from './platforms/types'
import { openArchiveReadOnly, ArchiveReadError } from './db-readonly'
import type { ArchiveFreshnessReader, HealthLabel } from './db-readonly'
import { resolveDbPathOrExit } from './db-path'
import { resolveArchiveKey } from './archive-key'
import { loadRegistry } from './account-registry'
import type { AccountRegistry, RegistryError } from './account-registry'
import { PLATFORMS } from './sync-all'
import { createPlatformRegistryForEnv, type PlatformRegistry } from './plugins/platform-registry'
import { logLoadReport } from './plugins/loader'

function formatTimestamp(ts: number): string {
  return new Date(ts * 1000).toLocaleString()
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

/**
 * "  [ok]", "  [<status>: <reason>]", "  [not yet checked]" for a Slack account without a
 * record, or "" for other platforms without one (slack-all-workspaces 11.2, 11.3).
 */
export function formatHealth(platform: Platform, health: HealthLabel | null): string {
  if (health === null) return platform === 'slack' ? '  [not yet checked]' : ''
  if (health.status === 'ok') return '  [ok]'
  return health.reason === null ? `  [${health.status}]` : `  [${health.status}: ${health.reason}]`
}

/** "  [2 chats quarantined, see khipu doctor]", or "" when none (failing-chat-quarantine 5.3). */
export function formatQuarantine(count: number): string {
  if (count <= 0) return ''
  return `  [${count} chat${count === 1 ? '' : 's'} quarantined, see khipu doctor]`
}

/** Pure: lines in output order, '' before each platform heading, no trailing newline. */
export function renderSyncStatus(
  registry: AccountRegistry,
  getFreshness: (platform: Platform, account: string) => Freshness,
  getHealth?: (platform: Platform, account: string) => HealthLabel | null,
  getQuarantined?: (platform: Platform, account: string) => number,
  platforms: readonly Platform[] = PLATFORMS,
): string[] {
  const lines: string[] = []
  for (const platform of platforms) {
    const accounts = registry.listAccounts(platform)
    if (accounts.length === 0) continue

    lines.push('', `${platform}:`)
    for (const account of accounts) {
      const health = getHealth === undefined ? '' : formatHealth(platform, getHealth(platform, account))
      const quarantine = getQuarantined === undefined ? '' : formatQuarantine(getQuarantined(platform, account))
      lines.push(`  ${account}: ${formatFreshness(getFreshness(platform, account))}${health}${quarantine}`)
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

/** Copies the .env keys that env does not define. A missing or unreadable file counts as absent. */
function loadEnvFile(envPath: string, env: NodeJS.ProcessEnv): void {
  let text: string
  try {
    text = fs.readFileSync(envPath, 'utf8')
  } catch {
    return
  }
  for (const [key, value] of Object.entries(dotenv.parse(text))) {
    if (!Object.prototype.hasOwnProperty.call(env, key)) env[key] = value
  }
}

/**
 * The accounts to list: those of khipu.config.json, and for a plugin platform without
 * any, the `default` account its sync uses when the plugin reports itself configured.
 */
export function withPluginDefaultAccounts(registry: AccountRegistry, platforms: PlatformRegistry, env: NodeJS.ProcessEnv): AccountRegistry {
  return {
    listAccounts: (platform) => {
      const accounts = registry.listAccounts(platform)
      if (accounts.length > 0 || !platforms.isPluginPlatform(platform)) return accounts
      try {
        return platforms.pluginFor(platform).isConfigured(env) === true ? ['default'] : []
      } catch {
        return []
      }
    },
    credentialsFor: (platform, account) => registry.credentialsFor(platform, account),
  }
}

/** Renders every line from the archive before returning, so a failure leaves no partial listing. */
function readSyncStatus(
  registry: AccountRegistry,
  platforms: readonly Platform[],
  dbPath: string,
  dbKey: string | undefined,
): string[] {
  const reader = openArchiveReadOnly(dbPath, dbKey)
  try {
    const health = reader.accountHealth
    const failures = reader.chatFailures
    return renderSyncStatus(
      registry,
      (platform, account) => resolveFreshness(reader, platform, account),
      health === undefined ? undefined : (platform, account) => health.call(reader, platform, account),
      failures === undefined
        ? undefined
        : (platform, account) => failures.call(reader, platform, account).filter((r) => r.quarantinedAt !== null).length,
      platforms,
    )
  } finally {
    reader.close()
  }
}

export interface SyncStatusOptions {
  cwd: string // run directory: .env and khipu.config.json
  dbPath: string // archive path
  env: NodeJS.ProcessEnv // mutated by .env loading (missing keys only)
  out: (text: string) => void // stdout writer
  err: (text: string) => void // stderr writer
}

/** Returns the exit code: 0 on a complete listing, 1 on a config or archive error. */
export function runSyncStatus({ cwd, dbPath, env, out, err }: SyncStatusOptions): number {
  const fail = (message: string): number => {
    err(`khipu sync: ${message}\n`)
    return 1
  }
  loadEnvFile(path.join(cwd, '.env'), env)

  let registry: AccountRegistry
  try {
    registry = loadRegistry(path.join(cwd, 'khipu.config.json'), env)
  } catch (error) {
    return fail(describeConfigError(error))
  }

  let dbKey: string | undefined
  try {
    dbKey = resolveArchiveKey(env)
  } catch (error) {
    return fail((error as Error).message)
  }

  // Synced built-in platforms first, then loaded plugin platforms in list order.
  // An unknown deployment profile loads no plugin.
  const platforms = createPlatformRegistryForEnv(env, cwd)
  logLoadReport(platforms.report, (line) => err(`${line}\n`))
  const accounts = withPluginDefaultAccounts(registry, platforms, env)

  let lines: string[]
  try {
    lines = readSyncStatus(accounts, platforms.syncedPlatforms(), dbPath, dbKey)
  } catch (error) {
    if (!(error instanceof ArchiveReadError)) throw error
    return fail(`cannot read the archive at ${dbPath}: ${error.message}`)
  }

  if (lines.length > 0) out(`${lines.join('\n')}\n`)
  return 0
}

if (require.main === module) {
  const code = runSyncStatus({
    cwd: process.cwd(),
    // Resolved before the run-directory .env is loaded, so that file cannot redirect it.
    dbPath: resolveDbPathOrExit(),
    env: process.env,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  })
  process.exit(code)
}
