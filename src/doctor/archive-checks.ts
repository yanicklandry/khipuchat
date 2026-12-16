// Freshness per platform account. Every import that loads the native SQLite
// module lives here, and the doctor loads this module with a dynamic import, so
// the other checks still run when that module cannot load (a Node ABI mismatch).
import * as fs from 'node:fs'
import Database from 'better-sqlite3-multiple-ciphers'
import { loadRegistry } from '../account-registry'
import { ArchiveReadError, openArchiveReadOnly, type ArchiveFreshnessReader } from '../db-readonly'
import type { Platform } from '../platforms/types'
import { PLATFORMS } from '../sync-all'
import { sanitizeLogMessage, type AccountStatus } from './sync-log'
import { describeQuarantineRule, syncCommand, type ChatFailureRecord, type QuarantineSettings } from '../platforms/chat-quarantine-settings'
import type { Finding } from './types'

const CHECK = 'freshness'
const QUARANTINE_CHECK = 'chat quarantine'
const MAX_LISTED_CHATS = 5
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
export function listConfiguredAccounts(
  configPath: string,
  env: NodeJS.ProcessEnv,
  platforms: readonly Platform[] = PLATFORMS,
): ArchiveAccount[] {
  const raw = readConfigObject(configPath)
  const accounts: ArchiveAccount[] = []
  // Invalid: the credentials check reports it. loadRegistry would parse it again and
  // throw an error quoting the file, which may hold a secret.
  if (raw === 'invalid') return accounts
  if (raw !== null && Object.keys(raw).length > 0) {
    for (const platform of platforms) {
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
  for (const platform of platforms) {
    for (const account of registry.listAccounts(platform)) accounts.push({ platform, account })
  }
  return accounts
}

/** The parsed config object; null when absent, 'invalid' when unreadable or not an object. */
function readConfigObject(configPath: string): Record<string, unknown> | null | 'invalid' {
  if (!fs.existsSync(configPath)) return null
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : 'invalid'
  } catch {
    return 'invalid'
  }
}

/**
 * Loads the native SQLite addon now. The driver loads it lazily on the first
 * connection, so without this an ABI mismatch would surface as a vague query failure.
 * An in-memory database touches no file.
 */
export function probeNativeModule(): void {
  new Database(':memory:').close()
}

const SQLITE_HEADER = 'SQLite format 3\0'

/**
 * True when opening the archive could create its -wal and -shm files: a WAL archive
 * (or an encrypted one, whose header cannot be read) whose files are absent because no
 * process has it open. Reading it then would leave new files beside the archive.
 */
export function wouldCreateWalFiles(dbPath: string): boolean {
  if (fs.existsSync(`${dbPath}-wal`) && fs.existsSync(`${dbPath}-shm`)) return false
  const header = Buffer.alloc(20)
  const fd = fs.openSync(dbPath, 'r')
  try {
    fs.readSync(fd, header, 0, header.length, 0)
  } finally {
    fs.closeSync(fd)
  }
  const plain = header.toString('latin1', 0, 16) === SQLITE_HEADER
  // Bytes 18 and 19 are 2 in WAL mode, 1 with a rollback journal.
  return !plain || header[18] === 2 || header[19] === 2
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
  if (wouldCreateWalFiles(dbPath)) {
    return {
      kind: 'failed',
      finding: {
        status: 'warn',
        check: CHECK,
        message:
          `not checked: no process has the archive open (no ${dbPath}-wal and -shm), ` +
          'and reading it now would create those files',
      },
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

export interface QuarantineInput {
  readonly accounts: readonly ArchiveAccount[]
  readonly reader: Partial<Pick<ArchiveFreshnessReader, 'chatFailures' | 'recordedSyncAt'>>
  readonly now: Date
  readonly settings: QuarantineSettings
}

function describeChat(record: ChatFailureRecord, now: Date): string {
  const since = record.firstFailedAt ?? record.quarantinedAt ?? record.lastAttemptAt
  const error = record.lastError === null ? '' : `: ${sanitizeLogMessage(record.lastError)}`
  return `${sanitizeLogMessage(record.chatLabel)} (failing ${formatAge(now.getTime() - since * 1000)}, ${record.consecutiveFailures} runs${error})`
}

function listChats(records: readonly ChatFailureRecord[], now: Date): string {
  const shown = records.slice(0, MAX_LISTED_CHATS).map((r) => describeChat(r, now)).join('; ')
  const more = records.length > MAX_LISTED_CHATS ? `; and ${records.length - MAX_LISTED_CHATS} more` : ''
  return shown + more
}

/**
 * Per account: a warning for quarantined chats (skipped by every run until they are
 * retried), an info line for chats that fail but are not yet quarantined (they hold the
 * account sync time back), and one for failing chats no sync has tried since the last
 * recorded sync (deleted, left, or now under another id) (failing-chat-quarantine 5.1, 5.2).
 * A read failure becomes a finding of its own, so the freshness findings still show.
 */
export function checkQuarantine(input: QuarantineInput): Finding[] {
  const findings: Finding[] = []
  for (const { platform, account } of input.accounts) {
    const subject = `${platform}/${account}`
    let records: ChatFailureRecord[]
    let recorded: number | null
    try {
      records = input.reader.chatFailures?.(platform, account) ?? []
      recorded = records.length === 0 ? null : (input.reader.recordedSyncAt?.(platform, account) ?? null)
    } catch (err) {
      findings.push({ status: 'warn', check: QUARANTINE_CHECK, subject, message: `not checked: ${err instanceof Error ? err.message : String(err)}` })
      continue
    }
    const command = syncCommand(platform, account)
    const forget = `${command} --forget-quarantined`
    const quarantined = records.filter((r) => r.quarantinedAt !== null)
    const failing = records.filter((r) => r.quarantinedAt === null && r.consecutiveFailures > 0)
    const unseen = failing.filter((r) => recorded !== null && r.lastAttemptAt < recorded)
    const active = failing.filter((r) => !unseen.includes(r))
    if (quarantined.length > 0) {
      findings.push({
        status: 'warn',
        check: QUARANTINE_CHECK,
        subject,
        message:
          `${quarantined.length} chat(s) quarantined, skipped by every sync and retried every ${input.settings.retryHours} h; ` +
          `their missed messages are fetched once they recover: ${listChats(quarantined, input.now)}`,
        fix: `${command} --retry-quarantined (or, for a chat that is gone for good, ${forget})`,
      })
    }
    if (active.length > 0) {
      findings.push({
        status: 'info',
        check: QUARANTINE_CHECK,
        subject,
        message:
          `${active.length} chat(s) failing, which keeps this account's sync time from moving ` +
          `(${describeQuarantineRule(input.settings)}): ${listChats(active, input.now)}`,
      })
    }
    if (unseen.length > 0) {
      findings.push({
        status: 'info',
        check: QUARANTINE_CHECK,
        subject,
        message:
          `${unseen.length} chat(s) failed and no sync has tried them since (deleted, left, or now under another id?); ` +
          `they are read from where they stopped if they come back: ${listChats(unseen, input.now)}`,
        fix: `${forget}, if they are gone for good`,
      })
    }
  }
  return findings
}
