// Freshness per platform account. Every import that loads the native SQLite
// module lives here, and the doctor loads this module with a dynamic import, so
// the other checks still run when that module cannot load (a Node ABI mismatch).
import * as fs from 'node:fs'
import { loadRegistry } from '../account-registry'
import { ArchiveReadError, openArchiveReadOnly, type ArchiveFreshnessReader } from '../db-readonly'
import type { Platform } from '../platforms/types'
import { PLATFORMS } from '../sync-all'
import type { AccountStatus } from './sync-log'
import type { Finding } from './types'

const CHECK = 'freshness'
const HOUR_MS = 3_600_000

export interface ArchiveAccount {
  readonly platform: Platform
  readonly account: string
}

/**
 * The configured accounts. Names come from khipu.config.json itself, so an unset
 * variable (reported by the credentials check) does not hide its account; without
 * a config, the legacy accounts that loadRegistry derives from the environment.
 */
export function listConfiguredAccounts(configPath: string, env: NodeJS.ProcessEnv): ArchiveAccount[] {
  const raw = readConfigObject(configPath)
  const accounts: ArchiveAccount[] = []
  if (raw !== null && Object.keys(raw).length > 0) {
    for (const platform of PLATFORMS) {
      const entries = raw[platform]
      if (!Array.isArray(entries)) continue
      for (const entry of entries) {
        const name = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>).name : undefined
        if (typeof name === 'string' && name !== '') accounts.push({ platform, account: name })
      }
    }
    return accounts
  }
  const registry = loadRegistry(configPath, env)
  for (const platform of PLATFORMS) {
    for (const account of registry.listAccounts(platform)) accounts.push({ platform, account })
  }
  return accounts
}

/** The parsed config object; null when absent or unusable (the credentials check reports why). */
function readConfigObject(configPath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export type OpenedArchive =
  | { readonly kind: 'open'; readonly reader: ArchiveFreshnessReader }
  | { readonly kind: 'failed'; readonly finding: Finding }

/** Opens the archive read-only; creates nothing. Failure texts never hold the key. */
export function openArchive(dbPath: string, dbKey: string | undefined): OpenedArchive {
  if (!fs.existsSync(dbPath)) {
    return {
      kind: 'failed',
      finding: { status: 'error', check: CHECK, message: `no archive at ${dbPath}`, fix: 'check KHIPU_DB_PATH, or run a first sync' },
    }
  }
  try {
    return { kind: 'open', reader: openArchiveReadOnly(dbPath, dbKey) }
  } catch (err) {
    if (!(err instanceof ArchiveReadError)) throw err
    return { kind: 'failed', finding: { status: 'error', check: CHECK, message: `cannot read the archive at ${dbPath}: ${err.message}` } }
  }
}

export interface FreshnessInput {
  readonly accounts: readonly ArchiveAccount[]
  readonly reader: Pick<ArchiveFreshnessReader, 'recordedSyncAt' | 'newestMessageAt'>
  readonly now: Date
  readonly staleMs: number
  /** Why this host cannot run the platform, or null. */
  readonly hostRefusal: (platform: Platform) => string | null
  /** The latest Sync log result per "platform/account", when known. */
  readonly logStatus: (subject: string) => AccountStatus | undefined
}

/**
 * One finding per account. The daemon does not record its own syncs in the archive,
 * so a stale recorded sync is not held against an account whose last cycle in the
 * Sync log succeeded; the newest message still is.
 */
export function checkFreshness(input: FreshnessInput): Finding[] {
  const { now, staleMs } = input
  return input.accounts.map(({ platform, account }): Finding => {
    const subject = `${platform}/${account}`
    const refusal = input.hostRefusal(platform)
    if (refusal !== null) return { status: 'info', check: CHECK, subject, message: `not run on this host: ${refusal}` }

    const recorded = input.reader.recordedSyncAt(platform, account)
    const newest = input.reader.newestMessageAt(platform, account)
    if (recorded === null && newest === null) {
      return { status: 'warn', check: CHECK, subject, message: 'never synced: no recorded sync and no archived message' }
    }
    const lastCycleOk = input.logStatus(subject)?.kind === 'ok'
    const ageOf = (seconds: number): number => now.getTime() - seconds * 1000
    const staleSync = recorded !== null && ageOf(recorded) > staleMs && !lastCycleOk
    const staleMessage = newest === null || ageOf(newest) > staleMs

    const parts = [
      recorded === null ? 'no recorded sync' : `last recorded sync ${formatAge(ageOf(recorded))} ago`,
      newest === null ? 'no archived message' : `newest message ${formatAge(ageOf(newest))} ago`,
    ]
    if (lastCycleOk) parts.push('the last daemon cycle succeeded')
    const stale = staleSync || staleMessage
    return {
      status: stale ? 'warn' : 'ok',
      check: CHECK,
      subject,
      message: `${parts.join(', ')}${stale ? ` (threshold ${formatAge(staleMs)})` : ''}`,
    }
  })
}

/** "45 min", "5 h", "12 d". */
export function formatAge(ms: number): string {
  if (ms < HOUR_MS) return `${Math.max(0, Math.floor(ms / 60_000))} min`
  if (ms < 48 * HOUR_MS) return `${Math.floor(ms / HOUR_MS)} h`
  return `${Math.floor(ms / (24 * HOUR_MS))} d`
}
